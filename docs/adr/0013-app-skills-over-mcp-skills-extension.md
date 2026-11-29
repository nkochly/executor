# 0013. App skills over the MCP skills extension

Date: 2026-11-24, rewritten 2026-11-29

## Context

Claude reads skills from an MCP server through the skills extension
(`io.modelcontextprotocol/skills`): `skills/list`, `skills/get`, and `resources/read` on
`skill://` URIs. Executor already serves each app's skills through its own `skills` tool. Which
apps a caller has depends on the caller, so the skills cannot be registered once at start-up, which
is all Effect's MCP server offers.

The fork first served them through its own Effect patch, `McpServer.registerSkillSource`, and its
own `skill-source.ts`, which listed every skill as `resources: "dynamic"`. A day later upstream
landed the same feature as `McpServer.skillCatalog` and `skill-catalog.ts` (upstream e754f9d6,
05ca93ac). Both edited `patches/effect@4.1.4.patch`, so keeping ours meant every later upstream port
of that patch conflicted. Ports come from upstream's own commits, so the fork moved onto upstream's.

## Decision

Executor's MCP server registers upstream's catalog (`skillCatalog`,
`packages/mcp/src/implementation/skill-catalog.ts`) through upstream's part of the Effect patch,
`patches/effect-mcp-skill-catalog.md`, taken verbatim. The fork's own parts of that patch (MCP
tasks, native input required, events and the rest) stay as they were.

- The catalog reads each app's whole skill bundle through `McpBackend.bundleSkills`, authorized
  as `listSkills` is and with the caller's linked accounts, so a caller sees only the skills of
  the apps it already reaches. The Cloudflare host's MCP session objects pass `bundleSkills`
  over the same backend socket as every other backend call (`mcp-remote.ts`).
- A skill's URI is `skill://<app slug>/<skill name>/SKILL.md`; its other files sit beside it.
  Each listed skill carries its file manifest (each file's digest and size), computed per request.
- A listing waits at most five seconds for each app; a load still running goes on for up to a
  minute and serves a later listing. An app whose skills fail, or that needs an account the
  caller has not linked, is left out of the listing; a failed read is an internal error that
  carries a failure reference.
- Skills of imported MCP servers (decision record 0015) are dynamic app skills, so the catalog
  serves them like any other app's.
- Rejected: keeping the fork's `registerSkillSource`. It did the same job and conflicted with
  every upstream change to the shared patch.

## Consequences

The `skills` tool stays for clients without the extension. A client with it sees each skill twice
over: as an MCP skill and through the tool. Both read the same skills, so they agree. A listing
now loads every file of every reached app's skills rather than naming them, within the shared
skill limits. In the minutes after the deploy that added `bundleSkills`, before the product object
moved to the new version, a new session object asked an old product for a method it did not have,
so a Skills extension listing failed there; the `skills` tool kept working. Upstream's scenarios in `e2e/tests/mcp-skills-extension.spec.ts` hold the behavior;
upstream's "loads together" scenario is not ported, because it reads span trees through telemetry
helpers the fork's e2e support does not have.
