import { WorkerEntrypoint } from "cloudflare:workers";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import {
  probeRead,
  probeService,
  type ProbeAnswer,
  type ProbeHidden,
  type ProbeKeyRange,
  type ProbeObjectKind,
  type ProbeObjectStorage,
  type ProbeParam,
  type ProbeRead,
  type ProbeTarget,
} from "../../../../vendor/probe-query/src/probe-query.ts";
import { productLocation, productStub } from "@executor-js/hosted-cloudflare/product-location";
import type { Environment } from "./worker.ts";

export const PRODUCT_HIDDEN: ProbeHidden = {
  tables: ["executor_account_connections"],
  keyPrefixes: ["artifacts-token:"],
  columns: {
    session: ["token"],
    account: ["accessToken", "refreshToken", "idToken", "password"],
    apikey: ["key"],
    verification: ["value"],
    oauthAccessToken: ["token"],
    oauthRefreshToken: ["token", "rotationReplayResponse"],
    oauthClient: ["clientSecret"],
    executor_accounts: ["encrypted_credentials"],
    executor_oauth_grants: ["encrypted"],
    executor_oauth_attempts: ["encrypted"],
    executor_oauth_clients: ["encrypted"],
    executor_stored_oauth_clients: ["encrypted"],
    executor_webhooks: ["encrypted"],
    executor_event_subscriptions: ["encrypted"],
  },
};

export const MCP_SESSION_HIDDEN: ProbeHidden = {};

const hiddenSummary = Object.entries(PRODUCT_HIDDEN.columns ?? {})
  .map(([table, columns]) => `${table}.${columns.join(`, ${table}.`)}`)
  .join(", ");

export const EXECUTOR_PROBE_KINDS: readonly ProbeObjectKind[] = [
  {
    kind: "product",
    naming: "product, the one product object",
    about: `The product: people, organizations and sessions (Better Auth tables), apps, deployments, accounts, installations, schedules, webhooks and workflow runs (executor_*), and access, groups, bundles and tool calls (hosted_*). Hidden, since they hold sign-in tokens or credentials: the table executor_account_connections, the columns ${hiddenSummary}, and keys under artifacts-token:. Name the columns you want; SELECT * on those tables is refused.`,
    reads: "sql",
    hidden: PRODUCT_HIDDEN,
    queries: [
      {
        title: "Organizations",
        sql: "SELECT id, name, slug, createdAt FROM organization ORDER BY createdAt",
      },
      {
        title: "People",
        sql: 'SELECT id, name, email, role, createdAt FROM "user" ORDER BY createdAt DESC LIMIT 100',
      },
      {
        title: "Sessions, newest first",
        sql: 'SELECT id, userId, activeOrganizationId, expiresAt, updatedAt FROM "session" ORDER BY updatedAt DESC LIMIT 50',
      },
      {
        title: "Apps",
        sql: "SELECT id, slug, name, owner, active_deployment, created_at FROM executor_apps ORDER BY created_at DESC LIMIT 100",
      },
      {
        title: "Accounts",
        sql: "SELECT id, owner, provider, method, label, credential_generation, created_at FROM executor_accounts ORDER BY created_at DESC LIMIT 100",
      },
      {
        title: "Sign-in grants by status",
        sql: "SELECT status, count(*) AS grants FROM executor_oauth_grants GROUP BY status",
      },
      {
        title: "Latest tool calls",
        sql: "SELECT started_at, app_name, tool, status, error_type, duration_ms, user_name FROM hosted_tool_calls ORDER BY started_at DESC LIMIT 50",
      },
      {
        title: "Schedules",
        sql: "SELECT id, app, name, enabled, next_at, active_run FROM executor_schedules ORDER BY next_at LIMIT 100",
      },
    ],
  },
  {
    kind: "mcp-session",
    naming:
      "the session object's name: the product location, a colon and the caller's key, as the product's sessionHost names it",
    about:
      "One caller's MCP session object: its stored MCP sessions, one key each (mcp-session:<mode>:<session id>), kept 7 days.",
    reads: "keys",
    hidden: MCP_SESSION_HIDDEN,
    queries: [],
  },
];

export const productProbeRead = (
  storage: DurableObjectStorage,
  read: ProbeRead,
): Promise<ProbeAnswer> =>
  probeRead(storage as unknown as ProbeObjectStorage, read, PRODUCT_HIDDEN);

export const mcpSessionProbeRead = (
  storage: DurableObjectStorage,
  read: ProbeRead,
): Promise<ProbeAnswer> =>
  probeRead(storage as unknown as ProbeObjectStorage, read, MCP_SESSION_HIDDEN);

interface Probed {
  probeRead(read: ProbeRead): Promise<ProbeAnswer>;
}

const about = (kind: string) => EXECUTOR_PROBE_KINDS.find((k) => k.kind === kind)!;

export class Probe extends WorkerEntrypoint<Environment> {
  #service = probeService([
    {
      about: about("product"),
      open: async (name) =>
        name === "product"
          ? {
              read: (read) =>
                (productStub(this.env.PRODUCT, this.env) as unknown as Probed).probeRead(read),
            }
          : null,
    },
    {
      about: about("mcp-session"),
      open: async (name) => {
        const sessions = this.env.MCP_SESSIONS;
        const hint = productLocation(this.env);
        if (
          sessions === undefined ||
          name.length > 512 ||
          (hint !== undefined && !name.startsWith(`${hint}:`))
        )
          return null;
        const stub =
          hint === undefined
            ? sessions.getByName(name)
            : sessions.getByName(name, { locationHint: hint });
        return { read: (read) => (stub as unknown as Probed).probeRead(read) };
      },
    },
  ]);

  async kinds(): Promise<readonly ProbeObjectKind[]> {
    return this.#service.kinds();
  }

  async query(target: ProbeTarget, sql: string, params?: readonly ProbeParam[]) {
    return this.#service.query(target, sql, params ?? []);
  }

  async schema(target: ProbeTarget, table?: string) {
    return this.#service.schema(target, table);
  }

  async keys(target: ProbeTarget, range?: ProbeKeyRange) {
    return this.#service.keys(target, range ?? {});
  }
}
