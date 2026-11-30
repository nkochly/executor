import { expect, layer } from "@effect/vitest";
import { Effect, Schedule, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { Actors, password } from "../support/actors.ts";
import { Api, body, type Session } from "../support/api.ts";
import { appsManifest } from "../support/apps-release.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App, Resource } from "../support/contracts.ts";
import { McpClient } from "../support/mcp-client.ts";
import { scenarios } from "../test-plan.ts";

const groupCount = 101;
const extraMembers = 99;
const bundledApps = 101;
const runCount = 101;

const probeSource = (
  marker: string,
) => `import { defineApp, object, string, query, router } from "apps";
export default defineApp({}, { tools: router({
  probe: query({ description: "Many groups probe ${marker}.", input: object({}), output: string() }, async () => "${marker}"),
}) });`;

const Group = Schema.Struct({
  id: Schema.String,
  revision: Schema.String,
  memberIds: Schema.Array(Schema.String),
});
const GroupsView = Schema.Struct({
  groups: Schema.Array(Group),
  members: Schema.Array(Schema.Struct({ id: Schema.String, email: Schema.String })),
});
const Revision = Schema.Struct({ revision: Schema.String });
const Audience = Schema.Struct({
  audience: Schema.Struct({
    kind: Schema.String,
    groups: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});
const Bundle = Schema.Struct({
  id: Schema.String,
  revision: Schema.String,
  apps: Schema.Array(Schema.Struct({ app: Schema.String })),
  groups: Schema.Array(Schema.String),
});
const Key = Schema.Struct({ id: Schema.String, key: Schema.RedactedFromValue(Schema.String) });
const CallPage = Schema.Struct({
  total: Schema.Number,
  items: Schema.Array(
    Schema.Struct({
      run: Schema.NullOr(Schema.Struct({ id: Schema.String, calls: Schema.Number })),
    }),
  ),
});

layer(HostedLive, { excludeTestServices: true })("Many groups and runs", (it) => {
  it.effect(
    scenarios.manyGroupsOnSqlite.title,
    (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const api = yield* Api,
            actors = yield* Actors;
          const prefix = `/api/organizations/${actors.organization.id}`;
          const run = randomUUID().slice(0, 8);
          const ok = (response: { readonly status: number; readonly body: unknown }) =>
            expect(response.status, JSON.stringify(response.body)).toBe(200);
          const throttled = <A extends { readonly status: number }, E, R>(
            request: Effect.Effect<A, E, R>,
          ) =>
            request.pipe(
              Effect.repeat({
                until: (response) => response.status !== 429,
                schedule: Schedule.spaced("2 seconds"),
              }),
            );

          const joined = yield* Effect.forEach(
            Array.from({ length: extraMembers }, (_, index) => `many-${run}-${index}@example.test`),
            (email) =>
              Effect.gen(function* () {
                const invitation = yield* throttled(
                  api.request(actors.owner, "POST", "/api/auth/organization/invite-member", {
                    email,
                    role: "member",
                    organizationId: actors.organization.id,
                  }),
                );
                ok(invitation);
                const { id } = yield* body(Resource, invitation);
                const session = yield* api.session();
                ok(
                  yield* throttled(
                    api.request(session, "POST", "/api/auth/self-host/register", {
                      invitation: id,
                      email,
                      name: `Many ${email}`,
                      password,
                    }),
                  ),
                );
                yield* Effect.addFinalizer(() =>
                  throttled(
                    api.request(actors.owner, "POST", "/api/auth/organization/remove-member", {
                      organizationId: actors.organization.id,
                      memberIdOrEmail: email,
                    }),
                  ).pipe(Effect.map(ok), Effect.orDie),
                );
                return email;
              }),
            { concurrency: 4 },
          );
          const directory = yield* body(
            GroupsView,
            yield* api.request(actors.owner, "GET", `${prefix}/groups`),
          );
          const everyone = directory.members.map((member) => member.id);
          expect(everyone.length).toBeGreaterThan(100);
          const member = directory.members.find((item) => item.email === "member@example.test");
          if (member === undefined) return yield* Effect.die(new Error("No member actor"));
          expect(joined.every((email) => directory.members.some((item) => item.email === email)));

          const createGroup = (name: string, memberIds: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const response = yield* api.request(actors.owner, "POST", `${prefix}/groups`, {
                name,
                description: "",
                memberIds,
              });
              ok(response);
              const group = yield* body(Group, response);
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  const current = yield* body(
                    Group,
                    yield* api.request(actors.owner, "GET", `${prefix}/groups/${group.id}`),
                  );
                  ok(
                    yield* api.request(actors.owner, "DELETE", `${prefix}/groups/${group.id}`, {
                      revision: current.revision,
                    }),
                  );
                }).pipe(Effect.orDie),
              );
              return group;
            });
          const all = yield* createGroup(`Everyone ${run}`, everyone);
          expect(all.memberIds.length).toBe(everyone.length);
          const groups = yield* Effect.forEach(
            Array.from({ length: groupCount }, (_, index) => `Many ${run} ${index}`),
            (name) => createGroup(name, [member.id]),
            { concurrency: 4 },
          );
          const groupIds = groups.map((group) => group.id);

          const listedBy = (actor: Session) =>
            Effect.gen(function* () {
              const response = yield* api.request(actor, "GET", `${prefix}/groups`);
              ok(response);
              const listed = yield* body(GroupsView, response);
              return new Set(listed.groups.map((group) => group.id));
            });
          const ownerSees = yield* listedBy(actors.owner);
          expect(
            [all.id, ...groupIds].every((id) => ownerSees.has(id)),
            "An owner lists every group",
          ).toBe(true);
          const memberSees = yield* listedBy(actors.member);
          expect(
            [all.id, ...groupIds].every((id) => memberSees.has(id)),
            "A member lists every group they are in",
          ).toBe(true);

          const deploy = (actor: Session, name: string) =>
            Effect.gen(function* () {
              const response = yield* api.request(actor, "POST", `${prefix}/apps/deploy`, {
                name,
                files: [{ path: "index.ts", content: probeSource(name) }, appsManifest],
              });
              ok(response);
              const app = yield* body(App, response);
              yield* Effect.addFinalizer(() =>
                api
                  .request(actors.owner, "DELETE", `${prefix}/apps/${app.id}`)
                  .pipe(Effect.map(ok), Effect.orDie),
              );
              return app;
            });
          const own = yield* deploy(actors.member, `Member shares ${run}`);
          const access = `${prefix}/apps/${own.id}/access`;
          const current = yield* body(Revision, yield* api.request(actors.member, "GET", access));
          const shared = yield* api.request(actors.member, "PATCH", access, {
            revision: current.revision,
            audience: { kind: "groups", groups: groupIds },
          });
          ok(shared);
          expect(
            [...((yield* body(Audience, shared)).audience.groups ?? [])].toSorted(),
            "A member shares their app with every group they are in",
          ).toEqual([...groupIds].toSorted());

          const apps = yield* Effect.forEach(
            Array.from({ length: bundledApps }, (_, index) => `Bundled ${run} ${index}`),
            (name) => deploy(actors.owner, name),
            { concurrency: 8 },
          );
          const created = yield* api.request(actors.owner, "POST", `${prefix}/connection-bundles`, {
            name: `Many ${run}`,
            apps: apps.map((app) => ({ app: app.id, tools: { kind: "readOnly" } })),
            groups: groupIds,
          });
          ok(created);
          const bundle = yield* body(Bundle, created);
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const response = yield* api.request(
                actors.owner,
                "DELETE",
                `${prefix}/connection-bundles/${bundle.id}`,
                { revision: bundle.revision },
              );
              ok(response);
            }).pipe(Effect.orDie),
          );
          expect(bundle.apps.length, "A bundle holds every app").toBe(bundledApps);
          expect(bundle.groups.length, "A bundle reaches every group").toBe(groupCount);
        }),
      ),
    { timeout: 900_000 },
  );

  it.effect(
    scenarios.manyRunsOnSqlite.title,
    (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const api = yield* Api,
            actors = yield* Actors,
            mcp = yield* McpClient;
          const prefix = `/api/organizations/${actors.organization.id}`;
          const run = randomUUID().slice(0, 8);
          const deployed = yield* api.request(actors.owner, "POST", `${prefix}/apps/deploy`, {
            name: `Many runs ${run}`,
            files: [{ path: "index.ts", content: probeSource(run) }, appsManifest],
          });
          expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
          const app = yield* body(App, deployed);
          yield* Effect.addFinalizer(() =>
            api.request(actors.owner, "DELETE", `${prefix}/apps/${app.id}`).pipe(Effect.orDie),
          );
          const created = yield* api.request(actors.owner, "POST", "/api/auth/api-key/create", {
            name: `Many runs ${run}`,
          });
          expect(created.status).toBe(200);
          const key = yield* body(Key, created);
          yield* Effect.addFinalizer(() =>
            api
              .request(actors.owner, "POST", "/api/auth/api-key/delete", { keyId: key.id })
              .pipe(Effect.orDie),
          );
          const client = yield* mcp.connect(key.key, "many-runs", {
            organization: actors.organization.id,
          });
          const tool = `tools[${JSON.stringify(app.slug)}].probe`;
          yield* Effect.forEach(
            Array.from({ length: runCount }, (_, index) => index),
            (index) =>
              client.use(`Run ${index}`, (client, signal) =>
                client
                  .callTool(
                    { name: "execute", arguments: { code: `return await ${tool}({});` } },
                    undefined,
                    { signal },
                  )
                  .then((result) =>
                    expect(result.isError, JSON.stringify(result.content)).not.toBe(true),
                  ),
              ),
            { concurrency: 4 },
          );
          const path = `${prefix}/tool-calls?app=${app.id}&range=24h&limit=200`;
          const page = yield* api.request(actors.owner, "GET", path).pipe(
            Effect.flatMap((response) => {
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              return body(CallPage, response);
            }),
            Effect.repeat({
              until: ({ total }) => total >= runCount,
              schedule: Schedule.spaced("200 millis"),
            }),
            Effect.timeout("30 seconds"),
          );
          const runs = new Set(
            page.items.flatMap((item) => (item.run === null ? [] : [item.run.id])),
          );
          expect(runs.size, "One page shows more runs than one SQLite statement binds").toBe(
            runCount,
          );
          expect(page.items.every((item) => item.run?.calls === 1)).toBe(true);
        }).pipe(Effect.provide(McpClient.layer)),
      ),
    { timeout: 600_000 },
  );
});
