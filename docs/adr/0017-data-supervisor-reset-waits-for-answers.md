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
- Two fork-owned scenarios hold both; upstream's reset scenarios stay as upstream wrote them.
  `app-data-reset-early-call.spec.ts` runs with an app Worker limit of two and the e2e-only
  `EXECUTOR_TEST_SUPERVISOR_START_DELAY_MS`, which holds each call 8 s between its arrival and
  the facet. Selection 1's write leaves its facet the supervisor's last. Linking selection 2
  sends its webhook setup to the supervisor, and selection 2's slow read follows at once; both
  are held, so another app's call then makes the limit unload selection 1's data Worker while
  neither has reached the facet. The reset's checks run 10 s later, with the read in the facet.
  The read must not be sent again. It is a read because a write arms the supervisor's alarm, and
  the alarm's request would hold the reset off and hide the gap.
  `app-data-reset-evaluated.spec.ts` holds a reset's input for five seconds. The first listing of
  app A's tools, sent as B's call starts A's reset, evaluates A's tools and writes the result to
  A's supervisor during the hold; the write must be kept. Its read of a kept result meets the hold
  too, but the listing's evaluation outruns the held read and ends it, so only the write shows
  the gap.

## Consequences

These lines differ from upstream's `workerd-entry.ts`; a port of upstream's supervisor keeps them
until upstream has its own fix. A supervisor that has a request in hand at its reset's checks
does not reset, and nothing checks again, as with upstream's request that arrives after the
unload. workerd then frees the unloaded facet Worker when it drops the idle object: in a local
run, the next call 13 s after the last answer started a new supervisor. So more resets are
skipped than before, and a burst of apps that each keep a call in flight frees that memory only
as their objects go idle.

The app Worker limit's wait for an unload that never settles (`app-worker-residency.ts`, 15 s,
then the call fails with `unloading`) is upstream's as it is. Its unload settles within 10 s
unless the request that runs it ends first, and neither a client giving up on that call nor a
supervisor holding its unload's reply made one hang in local runs, so no scenario can show a
change there.
