# 0016. App builds in their own Worker

Date: 2026-11-29

## Context

Every app call reaches the app host Worker (`executor-v2-apps`) twice: `/evaluated`, then the
`/rpc` socket the call runs on. That Worker also compiled apps, so it carried the bundler:
esbuild's WebAssembly (13.6 MB) and Tailwind's oxide (1.7 MB) beside 3.5 MB of JavaScript.
workerd compiles a Worker's WebAssembly modules when an isolate starts, whether or not any code
imports them, and `@cloudflare/worker-bundler` also starts loading esbuild when its module is
evaluated.

The app host serves few requests, so most calls found no warm isolate. Live, from 2026-11-28
traces: opening `/rpc` took 370 to 480 ms on a cold isolate and 14 to 54 ms on a warm one, and
most calls were cold. In local workerd the Worker took about 575 ms to start with the bundler and
about 205 ms without it. Compiling runs only when an app is deployed or checked; calls never need
it.

## Decision

- Compiling runs in a third Worker, `executor-builds` (`apps/hosted/cloudflare/builds-worker`),
  whose `AppBuilds.compile` runs `compileWorkerApp`. The app host reaches it through the
  `BUILDS` service binding; nothing else binds it, and it has no route.
- The app host stays upstream's shared host. `workerd-entry.ts` imports the compiler as
  `@executor-js/sdk/workerd/build`, and the Cloudflare app host's `wrangler.jsonc` aliases that
  to `apps-worker/src/remote-build.ts`, which asks `BUILDS` with the same signature. Self-host
  and local bundling resolve the real compiler, as before.
- Declaring an app's requirements still runs in the app host, which has the Worker Loader.
- Expected build failures (`RuntimeBuildFailed`, `RuntimeProtocolUnsupported`,
  `RuntimeAppsDependencyMissing`) cross the binding encoded, so the deploy still explains them; a
  binding that fails is a compile failure with its cause described.
- `cloudflare-app-builds.spec.ts` holds that the app host uploads no WebAssembly, builds an app
  through the builds Worker, and returns a build failure typed through both Workers.

## Consequences

An app host cold start no longer compiles 15 MB of WebAssembly, so the first hop of a cold call
is shorter. A deploy or check of an app adds one service binding hop and may cold-start the
builds Worker, which pays the start-up the app host no longer pays. The stack deploys three
Executor Workers.
