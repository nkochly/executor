import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { Actors } from "../support/actors.ts";
import { Api, body } from "../support/api.ts";
import { appsManifest } from "../support/apps-release.ts";
import { connectionsPath } from "../support/app-accounts.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App, Resource } from "../support/contracts.ts";
import { McpClient } from "../support/mcp-client.ts";
import { scenarios } from "../test-plan.ts";

const appCount = 105;
const accountCount = 105;

const probeSource = (
  marker: string,
) => `import { defineApp, object, string, query, router } from "apps";
export default defineApp({}, { tools: router({
  probe: query({ description: "Many apps probe ${marker}.", input: object({}), output: string() }, async () => "${marker}"),
}) });`;

const keysSource = `import { defineApp, defineProvider, secrets, object, string, query, router } from "apps";
const service = defineProvider({ name: "Many accounts key", auth: {
  key: secrets({ label: "API key", fields: object({ token: string() }) })
} });
export default defineApp({ user: { accounts: { service: service.many() } } }, async ctx => ({
  tools: router({
    count: query({ input: object({}), output: string() }, async () => String(ctx.user.accounts.service.length)),
  }),
}));`;

const Token = Schema.Struct({ key: Schema.RedactedFromValue(Schema.String), id: Schema.String });
const SearchPage = Schema.Struct({
  items: Schema.Array(Schema.Struct({ path: Schema.String, description: Schema.String })),
});
const Directory = Schema.Struct({
  apps: Schema.Array(Schema.Struct({ app: Schema.Struct({ id: Schema.String }) })),
  accounts: Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String }) })),
});

layer(HostedLive, { excludeTestServices: true })("Many apps discovery", (it) => {
  it.effect(
    scenarios.manyAppsDiscovery.title,
    (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const api = yield* Api,
            actors = yield* Actors,
            mcp = yield* McpClient;
          const prefix = `/api/organizations/${actors.organization.id}`;
          const run = randomUUID().slice(0, 8);
          const deploy = (name: string, content: string) =>
            Effect.gen(function* () {
              const response = yield* api.request(actors.owner, "POST", `${prefix}/apps/deploy`, {
                name,
                files: [{ path: "index.ts", content }, appsManifest],
              });
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              const app = yield* body(App, response);
              const path = `${prefix}/apps/${app.id}`;
              yield* Effect.addFinalizer(() =>
                api.request(actors.owner, "DELETE", path).pipe(
                  Effect.map((removed) => expect(removed.status).toBe(200)),
                  Effect.orDie,
                ),
              );
              return { app, path };
            });

          const probes = yield* Effect.forEach(
            Array.from({ length: appCount }, (_, index) => `m${run}x${index}`),
            (marker) =>
              deploy(`Many apps ${marker}`, probeSource(marker)).pipe(
                Effect.map(({ app }) => ({ marker, app })),
              ),
            { concurrency: 8 },
          );
          const keys = yield* deploy(`Many accounts ${run}`, keysSource);
          const accounts = yield* Effect.forEach(
            Array.from({ length: accountCount }, (_, index) => index),
            (index) =>
              Effect.gen(function* () {
                const started = yield* api.request(
                  actors.owner,
                  "POST",
                  connectionsPath(keys.path, "user", "service"),
                  {},
                );
                expect(started.status, JSON.stringify(started.body)).toBe(200);
                const pending = yield* body(Resource, started);
                const saved = yield* api.request(
                  actors.owner,
                  "POST",
                  `${prefix}/connections/${pending.id}/submit`,
                  { method: "key", label: `Many ${index}`, fields: { token: `many-${index}` } },
                );
                expect(saved.status, JSON.stringify(saved.body)).toBe(200);
                const account = (yield* body(Resource, saved)).id;
                yield* Effect.addFinalizer(() =>
                  api
                    .request(actors.owner, "DELETE", `${prefix}/accounts/${account}`)
                    .pipe(Effect.orDie),
                );
                return account;
              }),
            { concurrency: 1 },
          );

          const directory = yield* api.request(actors.owner, "GET", `${prefix}/resources`);
          expect(directory.status, JSON.stringify(directory.body)).toBe(200);
          const listed = yield* body(Directory, directory);
          const listedApps = new Set(listed.apps.map((entry) => entry.app.id));
          expect(
            probes.every(({ app }) => listedApps.has(app.id)),
            "The resource directory lists every app",
          ).toBe(true);
          const listedAccounts = new Set(listed.accounts.map((entry) => entry.account.id));
          expect(
            accounts.every((account) => listedAccounts.has(account)),
            "The resource directory lists every account",
          ).toBe(true);

          const created = yield* api.request(actors.owner, "POST", "/api/auth/api-key/create", {
            name: `Many apps ${run}`,
          });
          expect(created.status).toBe(200);
          const token = yield* body(Token, created);
          yield* Effect.addFinalizer(() =>
            api
              .request(actors.owner, "POST", "/api/auth/api-key/delete", { keyId: token.id })
              .pipe(Effect.orDie),
          );
          const client = yield* mcp.connect(token.key, "pat", {
            organization: actors.organization.id,
          });
          const last = probes.at(-1);
          if (last === undefined) return yield* Effect.die(new Error("No app was deployed"));
          const called = yield* client.use("Search one of many apps", (client, signal) =>
            client.callTool(
              { name: "search", arguments: { query: `Many apps probe ${last.marker}` } },
              undefined,
              { signal },
            ),
          );
          expect(called.isError, JSON.stringify(called.content)).not.toBe(true);
          const page = yield* Schema.decodeUnknownEffect(SearchPage)(called.structuredContent);
          expect(
            page.items.map((item) => item.path),
            "MCP search finds a tool of the last app deployed",
          ).toContain(`tools[${JSON.stringify(last.app.slug)}].probe`);
        }).pipe(Effect.provide(McpClient.layer)),
      ),
    { timeout: 600_000 },
  );
});
