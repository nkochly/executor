import { DurableObject } from "cloudflare:workers";
import { ConfigProvider, Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { sqliteLayer } from "fumadb-effect/sqlite";
import { sqliteDatabaseSchema } from "../../self-host/src/implementation/database-schema.ts";
import { mcpSessionProbeRead, PRODUCT_HIDDEN, productProbeRead } from "../src/probe.ts";
import type {
  ProbeAnswer,
  ProbeKeyRange,
  ProbeObjectKind,
  ProbeParam,
  ProbeRead,
  ProbeTarget,
} from "../../../../vendor/probe-query/src/probe-query.ts";

export { Probe } from "../src/probe.ts";

interface ProbeBinding {
  kinds(): Promise<readonly ProbeObjectKind[]>;
  query(target: ProbeTarget, sql: string, params?: readonly ProbeParam[]): Promise<ProbeAnswer>;
  schema(target: ProbeTarget, table?: string): Promise<ProbeAnswer>;
  keys(target: ProbeTarget, range?: ProbeKeyRange): Promise<ProbeAnswer>;
}

interface Environment {
  readonly PROBE: ProbeBinding;
  readonly MCP_SESSIONS: { getByName(name: string): { seed(): Promise<void> } };
}

const settings = { BETTER_AUTH_URL: "https://executor.test", BETTER_AUTH_SECRET: "0".repeat(64) };

export class Product extends DurableObject<Environment> {
  #ready: Promise<void> | undefined;
  #migrate() {
    return (this.#ready ??= Effect.runPromise(
      Layer.build(
        sqliteDatabaseSchema.pipe(
          Layer.provideMerge(sqliteLayer(this.ctx.storage)),
          Layer.provideMerge(Digest.layerWebCrypto),
        ),
      ).pipe(
        Effect.scoped,
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(settings))),
        Effect.orDie,
      ),
    ).then(async () => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('usr_1', 'Probe Person', 'probe@example.test', 1, 0, 0)`,
      );
      sql.exec(
        `INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('ses_1', 0, 'session-token-secret', 0, 0, 'usr_1')`,
      );
      sql.exec(
        `INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, createdAt, updatedAt) VALUES ('acc_1', 'a', 'webex', 'usr_1', 'access-token-secret', 'refresh-token-secret', 0, 0)`,
      );
      await this.ctx.storage.put("artifacts-token:repo", { version: 1, encrypted: "sealed" });
      await this.ctx.storage.put("product-setting", "kept");
    }));
  }
  async probeRead(read: ProbeRead): Promise<ProbeAnswer> {
    await this.#migrate();
    return productProbeRead(this.ctx.storage, read);
  }
}

export class Session extends DurableObject<Environment> {
  async seed(): Promise<void> {
    await this.ctx.storage.put("mcp-session:code:s1", { createdAt: 0 });
  }
  async probeRead(read: ProbeRead): Promise<ProbeAnswer> {
    return mcpSessionProbeRead(this.ctx.storage, read);
  }
}

interface Ask {
  readonly op: "query" | "schema" | "keys";
  readonly target: ProbeTarget;
  readonly sql?: string;
  readonly table?: string;
  readonly range?: ProbeKeyRange;
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/kinds") return Response.json(await env.PROBE.kinds());
    if (path === "/hidden") return Response.json(PRODUCT_HIDDEN);
    if (path === "/seed") {
      await env.MCP_SESSIONS.getByName("caller-1").seed();
      return Response.json({ ok: true });
    }
    const ask = (await request.json()) as Ask;
    const answer =
      ask.op === "query"
        ? await env.PROBE.query(ask.target, ask.sql ?? "")
        : ask.op === "schema"
          ? await env.PROBE.schema(ask.target, ask.table)
          : await env.PROBE.keys(ask.target, ask.range);
    return Response.json(answer);
  },
};
