import { env } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { describeBuildCause, RuntimeBuildFailed, type CodeFiles } from "@executor-js/sdk/core";
import type { WorkerHost } from "@executor-js/sdk/workerd/build";
import {
  AppBuildFailure,
  type AppBuilds,
  type CompiledApp,
} from "@executor-js/hosted-cloudflare-builds/reply";

const builds = (): AppBuilds | undefined => (env as { readonly BUILDS?: AppBuilds }).BUILDS;

export const compileWorkerApp = (
  files: CodeFiles,
  host: WorkerHost,
  publicPaths: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const binding = builds();
    if (binding === undefined || host.apps !== undefined)
      return yield* new RuntimeBuildFailed({
        stage: "compile",
        message: "This app host has no app builder.",
      });
    const reply = yield* Effect.tryPromise({
      try: () =>
        binding.compile({
          files,
          ...(host.registry === undefined ? {} : { registry: host.registry }),
          public: [...publicPaths],
        }),
      catch: (cause) =>
        new RuntimeBuildFailed({ stage: "compile", message: describeBuildCause(cause) }),
    });
    if (reply.ok) return reply.value satisfies CompiledApp;
    return yield* Schema.decodeUnknownEffect(AppBuildFailure)(reply.error).pipe(
      Effect.mapError(
        (cause) => new RuntimeBuildFailed({ stage: "compile", message: describeBuildCause(cause) }),
      ),
      Effect.flatMap(Effect.fail),
    );
  });
