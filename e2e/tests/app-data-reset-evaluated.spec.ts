import { expect, layer } from "@effect/vitest";
import { Effect, Redacted, Schedule, Schema } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { Api, body, type Session } from "../support/api.ts";
import { appsManifest } from "../support/apps-release.ts";
import { TestLive, withCase } from "../support/case.ts";
import { Telemetry } from "../support/evidence.ts";
import { Target } from "../support/platform.ts";
import { scenarios } from "../test-plan.ts";

const source = `import { defineApp, query, router, object, number } from "apps";
export default defineApp({}, {
  tools: router({
    count: query({ input: object({}), output: number() }, async ({ sql }) => sql.exec("SELECT n FROM counter").one().n),
  }),
});`;
const migration = {
  path: "migrations/0001_counter.sql",
  content: "CREATE TABLE counter (n INTEGER NOT NULL);\nINSERT INTO counter (n) VALUES (0);\n",
};
const Deployed = Schema.Struct({ app: Schema.Struct({ id: Schema.String }) });

layer(TestLive, { excludeTestServices: true })("App data reset evaluated", (it) => {
  it.effect(
    scenarios.appDataResetResendsEvaluated.title,
    (context) =>
      withCase(
        context,
        Effect.gen(function* () {
          const api = yield* Api;
          const target = yield* Target;
          const telemetry = yield* Telemetry;
          const session = yield* api.session();
          const agent: Session = {
            ...session,
            send: (method, path, data, headers = {}) => {
              const { origin: _origin, ...rest } = headers;
              return session.send(method, path, data, {
                ...rest,
                authorization: `Bearer ${Redacted.value(target.apiKey)}`,
              });
            },
          };
          const run = randomUUID().slice(0, 6);
          const deploy = (name: string) =>
            Effect.flatMap(
              api.request(agent, "POST", "/v1/apps/deploy", {
                owner: "local",
                name: `Reset evaluated ${run} ${name}`,
                files: [{ path: "index.ts", content: source }, appsManifest, migration],
              }),
              (response) => {
                expect(response.status, JSON.stringify(response.body).slice(0, 800)).toBe(200);
                return Effect.map(body(Deployed, response), (deployed) => deployed.app.id);
              },
            );
          const a = yield* deploy("a");
          const b = yield* deploy("b");
          for (const app of [a, b])
            yield* Effect.addFinalizer(() =>
              api.request(agent, "DELETE", `/v1/apps/${app}`).pipe(Effect.ignore),
            );
          const count = (app: string) =>
            Effect.flatMap(
              api.request(agent, "POST", "/v1/tools/call", {
                app,
                tool: "count",
                kind: "query",
                input: {},
              }),
              (response) =>
                Effect.sync(() =>
                  expect(response.status, JSON.stringify(response.body).slice(0, 400)).toBe(200),
                ),
            );

          yield* count(a);
          yield* count(b);
          const traceId = randomBytes(16).toString("hex");
          const listed = yield* api.request(agent, "GET", `/v1/tools/index?app=${a}`, undefined, {
            traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`,
          });
          expect(listed.status, JSON.stringify(listed.body).slice(0, 600)).toBe(200);
          const reads = yield* telemetry.query(traceId).pipe(
            Effect.map((found) =>
              found.data
                .map(({ span }) => span)
                .filter((span) => span.operationName === "storage.evaluated.read"),
            ),
            Effect.flatMap((spans) =>
              spans.length > 0 ? Effect.succeed(spans) : Effect.fail("No read reported yet"),
            ),
            Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 40 }),
          );
          yield* Effect.logInfo(
            `APP_DATA_RESET_EVALUATED ${JSON.stringify(reads.map((span) => span.tags))}`,
          );
          expect(
            reads.map((span) => span.tags["storage.evaluated.found"]),
            "the listing's read of A's kept listing was answered, and nothing was kept yet",
          ).toEqual(["false"]);
        }),
      ),
    { timeout: 120_000 },
  );
});
