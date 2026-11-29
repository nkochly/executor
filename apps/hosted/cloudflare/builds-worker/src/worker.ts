import { WorkerEntrypoint } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { compileWorkerApp } from "@executor-js/sdk/workerd/build";
import {
  AppBuildFailure,
  AppBuildRequest,
  type AppBuildReply,
  type AppBuilds as Contract,
} from "./reply.ts";

export class AppBuilds extends WorkerEntrypoint<Record<string, never>> implements Contract {
  compile(request: typeof AppBuildRequest.Encoded): Promise<AppBuildReply> {
    return Effect.runPromise(
      Schema.decodeUnknownEffect(AppBuildRequest)(request).pipe(
        Effect.orDie,
        Effect.flatMap(({ files, registry, public: publicPaths }) =>
          compileWorkerApp(files, registry === undefined ? {} : { registry }, publicPaths),
        ),
        Effect.map((value): AppBuildReply => ({ ok: true, value })),
        Effect.catch((error) =>
          Schema.encodeEffect(AppBuildFailure)(error).pipe(
            Effect.orDie,
            Effect.map((encoded): AppBuildReply => ({ ok: false, error: encoded })),
          ),
        ),
      ),
    );
  }
}

export default {
  fetch: () => new Response(null, { status: 404 }),
};
