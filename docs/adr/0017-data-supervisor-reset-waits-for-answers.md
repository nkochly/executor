# 0017. A data supervisor's reset waits for every answer

Date: 2026-11-30

## Context

Upstream 48162199 (our #150) resets an app's data supervisor once the app Worker limit has
unloaded its facet, so workerd frees the facet's Worker. A request that meets the reset before it
starts fails with the reset's reason, and the host sends it once more (`toSupervisor` in
`packages/sdk/src/implementation/workerd-entry.ts`). Upstream's reset went ahead when no request
had arrived since the unload began. That misses a request that arrived just before the unload
and had not reached the facet when the unload ran, and on Cloudflare a call another isolate's
runner sent, which this isolate's app Worker limit never holds. Each could be cut off in the facet
or on its reply after its write, and then be sent again: its write ran twice. Upstream v2 has the
same reset through ae95dcc1 (2026-11-29).

## Decision

- The supervisor counts every request it receives until it answers it (`#answer`). The reset
  goes ahead only when no request arrived since the unload began, none is unanswered and no page's
  socket is open, checked before and after `ctx.storage.sync()`, which lets earlier replies past
  the output gate.
- `/evaluated` goes through `toSupervisor` like the host's other requests. A cancel and an unload
  are not sent again: the cancel's call has ended, and the unload that started a reset left no
  facet loaded, so another unload would find nothing to unload on the next instance.
- `app-data-reset-selections.spec.ts` and `app-data-reset-resend.spec.ts` hold both, with the
  e2e-only `EXECUTOR_TEST_SUPERVISOR_START_DELAY_MS`, which holds a call between its arrival and
  the facet.

## Consequences

These lines differ from upstream's `workerd-entry.ts`; a port of upstream's supervisor keeps them
until upstream has its own fix. A supervisor that always has a request in hand resets later, so
its unloaded facet Worker's memory is freed later.

The app Worker limit's wait for an unload that never settles (`app-worker-residency.ts`, 15 s,
then the call fails with `unloading`) is upstream's as it is. Its unload settles within 10 s
unless the request that runs it ends first, and neither a client giving up on that call nor a
supervisor holding its unload's reply made one hang in local runs, so no scenario can show a
change there.
