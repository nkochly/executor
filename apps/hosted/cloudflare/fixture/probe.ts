import { DurableObject } from "cloudflare:workers";
import { ConfigProvider, Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { sqliteLayer } from "fumadb-effect/sqlite";
import { sqliteDatabaseSchema } from "../../self-host/src/implementation/database-schema.ts";
import { EXECUTOR_PROBE_KINDS, executorProbeRead, PRODUCT_HIDDEN } from "../src/probe.ts";
import type { ProbeAnswer, ProbeRead } from "../../../../vendor/probe-query/src/probe-query.ts";

interface Environment {
  readonly PRODUCT: { getByName(name: string): { read(read: ProbeRead): Promise<ProbeAnswer> } };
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
    ).then(() => {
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
    }));
  }
  async read(read: ProbeRead): Promise<ProbeAnswer> {
    await this.#migrate();
    return executorProbeRead(this.ctx.storage, PRODUCT_HIDDEN, read);
  }
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    if (new URL(request.url).pathname === "/kinds") return Response.json(EXECUTOR_PROBE_KINDS);
    const read = (await request.json()) as ProbeRead;
    return Response.json(await env.PRODUCT.getByName("product").read(read));
  },
};
