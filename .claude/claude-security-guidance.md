# Trifecta security guidance

The same in every Trifecta repo. Master copy: wiki_mcp `.claude/claude-security-guidance.md`, written to every repo by `npm run glossary:sync` there; never edit a copy. A repo's own security points sit in its `REVIEW.md`. Each rule below is one we already hold; report a change that breaks one as a finding.

## Secrets and credentials

- Every secret lives in Cloudflare Secrets Store and reaches a Worker through its binding in the Trifecta stack (wiki_mcp `trifecta/alchemy.run.ts`). Never a secret in code, a `vars` block, a `.dev.vars` file that is committed, a test fixture, a log line, an error message or a tool result.
- CI and agent containers hold no secret. Credentials are added at the runner's egress; a new one is a `DEPLOY_HOST_CREDENTIALS` entry in cf-github-runners, never container env.
- Only Nathan creates an Access service token or a Secrets Store secret. Flag any change that creates one.
- Compare tokens, signatures and MACs in constant time (`crypto.subtle.timingSafeEqual` or an HMAC verify), never with `===`.

## Who may do what

- Cloudflare Access is checked first on every route, before any other work. The only routes outside it are the ones a repo's `CLAUDE.md` names as exceptions (wiki `/hooks/*` and the connect host, the microsite door, wallflower's `SiteDoor`, the live check's token). A new route outside Access, or a new exception, is a finding.
- Identity comes from the verified Access JWT or OAuth token, never from a header, query string, body field or label the caller sets. `x-trifecta-acting-for` and Executor's who-is-calling label are labels: they never decide access on their own.
- Grants decide who may read. In the wiki, a missing grant answers exactly as a missing wiki does; nowhere does a refusal's text tell a caller that an item they cannot read exists.
- Muster: `requireCap` runs and fails closed before every `ProjectDO` call, in REST routes and every MCP tool wrapper. The wiki: one wiki id per tool call; no tool takes two.
- Every query that reads by id is scoped to the caller's tenant and project; an id from the caller is never trusted to belong to them.

## Text from outside

- Every read path that returns prose to a model goes through the one `spotlight()` (wiki_mcp `src/spotlight/spotlight.ts`, copied as `vendor/spotlight`), with `RETRIEVED_DATA_NOTICE`. A second copy, or a path that skips it, is a finding.
- Server text reaches the DOM with `textContent`, never `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` or `dangerouslySetInnerHTML`. Markdown is rendered only through the repo's existing sanitising renderer.
- The lookout sends Webex messages as `text`, never `markdown`.
- Validate every MCP tool input and REST body against its schema at the edge; error text the caller reads is a plain reason, never a stack, a SQL statement or another tenant's data.
- No `eval`, `new Function`, or shell string built from input. Executor runs agent programs only in its isolated Dynamic Worker with no outbound network.

## Outbound calls

- Every AI call goes through Cloudflare AI Gateway. No code calls a model provider's host directly, and the lookout uses no model at all.
- A fetch to a URL the caller supplied is a server-side request forgery risk: allow only named hosts, and never follow a redirect to another host.
- Webhooks are verified by signature before their body is read.

## Data and place

- Every Durable Object stub comes from the repo's one locator (`stubFor`, `boardStub`, `appData` in Executor), which creates it in US West. A stub made any other way is a finding.
- All data stays in the corporate Cloudflare account; never write data into a git repo.
- A delete of live data, an account or a resource needs Nathan's words naming the target; code that deletes in bulk needs a test showing what it keeps.
- Microsite-kit never names one site's customer on another site; the publish check fails closed and is never made advisory.

## Supply chain and CI

- Zero known CVEs. Fix by upgrading or an `overrides` entry. Only Nathan accepts an advisory: an `[[IgnoredVulns]]` entry in `osv-scanner.toml`, a `.gitleaksignore` line, a `nosemgrep` directive or a `.github/reviewed-pushes` entry is a finding unless the PR quotes his approval.
- Pin GitHub Actions by commit and dependencies by exact version where the repo already does. A workflow change keeps `permissions:` minimal and never runs untrusted PR code with a token that can write.
- Deploys come only from the Trifecta stack in wiki_mcp, from merged pull requests; a repo never deploys itself.
