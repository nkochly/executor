import { expect, layer } from "@effect/vitest";
import { Effect, Fiber, Redacted, Schedule, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { Api, body, type Session } from "../support/api.ts";
import { Telemetry } from "../support/evidence.ts";
import { connectLocalAccount } from "../support/app-accounts.ts";
import { appsManifest, databaseFiles } from "../support/apps-release.ts";
import { TestLive, withCase } from "../support/case.ts";
import { linkLocal } from "../support/local-links.ts";
import { Target } from "../support/platform.ts";
import { scenarios } from "../test-plan.ts";

const slowReadMs = 30_000;
const busyApp = (
  name: string,
) => `import { defineApp, defineProvider, secrets, object, string, number, query, mutation, router } from "apps";
const service = defineProvider({ name: ${JSON.stringify(name)}, auth: {
  key: secrets({ label: "Key", fields: object({ token: string() }) })
} });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export default defineApp({ user: { accounts: { service } } }, {
  tools: router({
    count: query({ input: object({}), output: number() }, async ({ sql }) => sql.exec("SELECT count(*) AS n FROM t").one().n),
    add: mutation({ input: object({}), output: number() }, async ({ sql }) => {
      sql.exec("INSERT INTO t (x) VALUES (1)");
      return sql.exec("SELECT count(*) AS n FROM t").one().n;
    }),
    slowCount: query({ input: object({}), output: number() }, async ({ sql }) => {
      await pause(${slowReadMs});
      return sql.exec("SELECT count(*) AS n FROM t").one().n;
    }),
  }),
});`;
const otherApp = `import { defineApp, query, router, object, number } from "apps";
export default defineApp({}, { tools: router({ ping: query({ input: object({}), output: number() }, async () => 1) }) });`;
const Deployed = Schema.Struct({ app: Schema.Struct({ id: Schema.String }) });
const Answered = Schema.Struct({ status: Schema.Literal("completed"), value: Schema.Number });
const SourceStatus = Schema.Struct({ account: Schema.String, status: Schema.String });

layer(TestLive, { excludeTestServices: true })("App data reset early call", (it) => {
  it.effect(
    scenarios.appDataResetKeepsEarlierSelection.title,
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
          const deploy = (name: string, files: ReadonlyArray<{ path: string; content: string }>) =>
            Effect.flatMap(
              api.request(agent, "POST", "/v1/apps/deploy", { owner: "local", name, files }),
              (response) => {
                expect(response.status, JSON.stringify(response.body).slice(0, 800)).toBe(200);
                return Effect.map(body(Deployed, response), (deployed) => deployed.app.id);
              },
            );
          const name = `Reset early call ${run}`;
          const busy = yield* deploy(name, [
            { path: "index.ts", content: busyApp(name) },
            appsManifest,
            ...databaseFiles(true),
            { path: "migrations/0002_t.sql", content: "CREATE TABLE t (x INTEGER NOT NULL);\n" },
          ]);
          const other = yield* deploy(`${name} other`, [
            { path: "index.ts", content: otherApp },
            appsManifest,
          ]);
          const accounts: string[] = [];
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              for (const app of [busy, other])
                yield* api.request(agent, "DELETE", `/v1/apps/${app}`);
              for (const account of accounts)
                yield* api.request(agent, "DELETE", `/v1/accounts/${account}`);
            }).pipe(Effect.ignore),
          );
          const settled = (account: string) =>
            api.request(agent, "GET", `/v1/apps/${busy}/webhook-sources`).pipe(
              Effect.flatMap((response) => body(Schema.Array(SourceStatus), response)),
              Effect.map((sources) => sources.find((source) => source.account === account)?.status),
              Effect.flatMap((status) =>
                status !== undefined && status !== "pending"
                  ? Effect.void
                  : Effect.fail(new Error("Webhook source setup has not finished")),
              ),
              Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 100 }),
            );
          for (const index of [1, 2]) {
            const connected = yield* connectLocalAccount(agent, {
              app: busy,
              requirement: "service",
              method: "key",
              label: `${name} ${index}`,
              fields: { token: `synthetic-early-call-${index}` },
            });
            accounts.push(connected.id);
            yield* settled(connected.id);
          }
          const link = (index: number) =>
            linkLocal(agent, busy, "service", accounts[index - 1]!).pipe(
              Effect.provideService(Api, api),
            );
          const call = (app: string, tool: string, kind: "query" | "mutation") =>
            Effect.flatMap(
              api.request(agent, "POST", "/v1/tools/call", { app, tool, kind, input: {} }),
              (response) => {
                expect(
                  response.status,
                  `${tool}: ${JSON.stringify(response.body).slice(0, 400)}`,
                ).toBe(200);
                return Effect.map(body(Answered, response), (answered) => answered.value);
              },
            );

          yield* link(1);
          yield* settled(accounts[0]!);
          expect(yield* call(busy, "add", "mutation")).toBe(1);
          yield* link(2);
          const read = yield* Effect.forkChild(call(busy, "slowCount", "query"));
          yield* Effect.sleep("1 second");
          yield* call(other, "ping", "query");
          expect(yield* Fiber.join(read), "the second selection's read answered").toBe(1);
          expect(yield* call(busy, "count", "query"), "the write ran once").toBe(1);
          yield* Effect.sleep("3 seconds");
          const resent = yield* telemetry.spans("runtime.workerd.call", {
            "executor.app.id": busy,
            "executor.runtime.resent": "true",
          });
          expect(resent.length, "calls of the app that met a reset and were sent again").toBe(0);
        }),
      ),
    { timeout: 240_000 },
  );
});
