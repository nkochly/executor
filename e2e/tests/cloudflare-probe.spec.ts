import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

class ProbeHost extends Context.Service<ProbeHost, { readonly origin: string }>()(
  "e2e/ProbeHost",
) {}

const probeHost = Layer.effect(
  ProbeHost,
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make("node", ["apps/hosted/cloudflare/scripts/probe-host.ts"], {
        extendEnv: true,
      }),
    );
    const line = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((text) => text.startsWith("listening ")),
      Stream.runHead,
      Effect.timeout("60 seconds"),
    );
    if (line._tag === "None") return yield* Effect.die(new Error("probe host exited"));
    return { origin: line.value.slice("listening ".length) };
  }),
).pipe(Layer.provide(NodeServices.layer), Layer.provideMerge(FetchHttpClient.layer));

const Kinds = Schema.Array(
  Schema.Struct({
    kind: Schema.String,
    queries: Schema.Array(Schema.Struct({ title: Schema.String, sql: Schema.String })),
  }),
);
const Answer = Schema.Struct({
  ok: Schema.Boolean,
  code: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  value: Schema.optional(Schema.Struct({ rows: Schema.Array(Schema.Array(Schema.Unknown)) })),
});
const Tables = Schema.Struct({
  ok: Schema.Boolean,
  value: Schema.optional(
    Schema.Array(Schema.Struct({ columns: Schema.Array(Schema.Struct({ name: Schema.String })) })),
  ),
});
const Hidden = Schema.Struct({
  tables: Schema.Array(Schema.String),
  columns: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

const product = { kind: "product", name: "product" };

const get = <S extends Schema.Top>(path: string, schema: S) =>
  Effect.gen(function* () {
    const { origin } = yield* ProbeHost;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.get(`${origin}${path}`));
    return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
  });

const ask = <S extends Schema.Top>(body: unknown, schema: S) =>
  Effect.gen(function* () {
    const { origin } = yield* ProbeHost;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`${origin}/`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
    );
    return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
  });

const query = (sql: string) => ask({ op: "query", target: product, sql }, Answer);

layer(probeHost, { excludeTestServices: true })("Cloudflare product probe", (it) => {
  it.effect("runs every query the product's probe kind lists against the migrated schema", () =>
    Effect.gen(function* () {
      const kinds = yield* get("/kinds", Kinds);
      const product = kinds.find((kind) => kind.kind === "product");
      expect(product?.queries.length).toBeGreaterThan(0);
      for (const { title, sql } of product?.queries ?? []) {
        const answer = yield* query(sql);
        expect({ title, ok: answer.ok, code: answer.code }).toEqual({
          title,
          ok: true,
          code: undefined,
        });
      }
    }).pipe(Effect.orDie),
  );

  it.effect("reads the rest of a person's session and sign-in, never their tokens", () =>
    Effect.gen(function* () {
      expect((yield* query('SELECT id, userId FROM "session"')).value?.rows).toEqual([
        ["ses_1", "usr_1"],
      ]);
      expect((yield* query("SELECT id, providerId, userId FROM account")).value?.rows).toEqual([
        ["acc_1", "webex", "usr_1"],
      ]);
      for (const sql of [
        'SELECT * FROM "session"',
        'SELECT token FROM "session"',
        `SELECT id FROM "session" WHERE token LIKE 'session-%'`,
        "SELECT accessToken FROM account",
        "SELECT length(refreshToken) FROM account",
        "SELECT * FROM account",
        "SELECT encrypted_credentials FROM executor_accounts",
        "SELECT id FROM executor_account_connections",
      ]) {
        const answer = yield* query(sql);
        expect({ sql, ok: answer.ok, code: answer.code }).toEqual({
          sql,
          ok: false,
          code: "hidden",
        });
      }
    }).pipe(Effect.orDie),
  );

  it.effect("hides only tables and columns the migrated schema has", () =>
    Effect.gen(function* () {
      const hidden = yield* get("/hidden", Hidden);
      const missing: string[] = [];
      for (const table of [...hidden.tables, ...Object.keys(hidden.columns)]) {
        const answer = yield* ask({ op: "schema", target: product, table }, Tables);
        const names = answer.value?.[0]?.columns.map((column) => column.name);
        if (names === undefined) missing.push(table);
        for (const name of hidden.columns[table] ?? [])
          if (names !== undefined && !names.includes(name)) missing.push(`${table}.${name}`);
      }
      expect(missing).toEqual([]);
    }).pipe(Effect.orDie),
  );

  it.effect("lists the product's keys without its Artifacts write tokens", () =>
    Effect.gen(function* () {
      const answer = yield* ask({ op: "keys", target: product }, Answer);
      expect(answer.value?.rows.map(([key]) => key)).toEqual(["product-setting"]);
    }).pipe(Effect.orDie),
  );

  it.effect(
    "reads a caller's MCP session keys, none of another caller's, and no product but the one",
    () =>
      Effect.gen(function* () {
        yield* get("/seed", Schema.Unknown);
        const kept = yield* ask(
          { op: "keys", target: { kind: "mcp-session", name: "caller-1" } },
          Answer,
        );
        expect(kept.value?.rows.map(([key]) => key)).toEqual(["mcp-session:code:s1"]);
        const unused = yield* ask(
          { op: "keys", target: { kind: "mcp-session", name: "caller-2" } },
          Answer,
        );
        expect(unused.value?.rows ?? []).toEqual([]);
        const other = yield* ask(
          { op: "keys", target: { kind: "product", name: "other" } },
          Answer,
        );
        expect(other.code).toBe("no_such_object");
      }).pipe(Effect.orDie),
  );
});
