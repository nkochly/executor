# 0018. The probe reads the product, never sign-in tokens

Date: 2026-12-01

## Context

The probe (common decision record 0005) gives an operator read-only SQL and key listings of every
Trifecta Durable Object. Nathan ruled on 2026-12-01 that it reads Executor too, "Everything but
sign-in tokens": people's Better Auth sessions and sign-ins, the product's own OAuth tokens and
clients, and the credentials of every connected account stay out.

## Decision

- `apps/hosted/cloudflare/src/probe.ts` exports a `Probe` entrypoint with no route, bound only
  by the probe Worker in the Trifecta stack. It serves two kinds: `product`, the one product
  object, reached through `productStub` so its location holds and a retired or restore-test
  object hands the read to the live one; and `mcp-session`, one caller's MCP session object,
  named as `sessionHost` in `product.ts` names it (the product location, a colon, the caller's key).
- `ExecutorProduct.probeRead` and `ExecutorMcpSession.probeRead` read through the probe reader,
  `vendor/probe-query/` (common `packages/probe-query`, written by common's `npm run sync` and held
  by its `check-mirror.mjs` in the comment-ratchet workflow; the formatter and linter skip
  `vendor/`, so the copy stays byte for byte).
- `PRODUCT_HIDDEN` names what is hidden. Columns, so the rest of each row stays readable:
  `session.token`; `account`'s access, refresh and ID tokens and password; `apikey.key`;
  `verification.value`; the OAuth provider's access and refresh tokens and client secrets; and
  the `encrypted` or `encrypted_credentials` column of accounts, grants, OAuth attempts, OAuth
  clients, stored OAuth clients, webhooks and event subscriptions. One table whole,
  `executor_account_connections`, whose `state` holds the account a finished connection made.
  A statement that reads a hidden column, compares it through an index, or reads a whole row of
  such a table is refused; `SELECT *` on those tables is refused, so name the columns. The
  `encrypted` payloads of tool approvals, events and workflow runs stay readable: they are
  ciphertext of tool input, not credentials, and no key leaves the product. The product's keys
  are served without `artifacts-token:`, each an app's sealed Artifacts write token.
- The product and the session object each have one read function, `productProbeRead` and
  `mcpSessionProbeRead`, which fixes what that object hides, so no caller passes a hidden set.
- A new table or column that holds a token or credential joins `PRODUCT_HIDDEN` in the same change.
- `cloudflare-probe.spec.ts` calls the real `Probe` entrypoint over a product object that
  migrates the real auth and product schemas and an MCP session object. It runs every query the
  `product` kind lists, holds every hidden table and column to a name the schema has, reads a
  session's and an account's other columns, holds each token read refused, and lists keys
  without the Artifacts tokens.

## Consequences

- An app's records the product keeps (`executor_app_records`) are served like any product table.
  The data an app keeps itself is not. It lives in facets of `AppDataSupervisor` in the apps Worker,
  which run the app's code from its `apps` release; reading one needs a `probeRead` in that
  framework, which reaches a live app only when Nathan moves it to the new release.
- The supervisor's own storage holds no app data and is not served either.
