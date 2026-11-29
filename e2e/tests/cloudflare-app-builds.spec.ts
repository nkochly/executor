import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { appsManifest } from "../support/apps-release.ts";

class AppBuildsHost extends Context.Service<AppBuildsHost, { readonly origin: string }>()(
  "e2e/AppBuildsHost",
) {}

const appBuildsHost = Layer.effect(
  AppBuildsHost,
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make("node", ["apps/hosted/cloudflare/scripts/app-builds-host.ts"], {
        extendEnv: true,
      }),
    );
    const line = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((text) => text.startsWith("listening ")),
      Stream.runHead,
      Effect.timeout("90 seconds"),
    );
    if (line._tag === "None") return yield* Effect.die(new Error("app builds host exited"));
    return { origin: line.value.slice("listening ".length) };
  }),
).pipe(Layer.provide(NodeServices.layer), Layer.provideMerge(FetchHttpClient.layer));

const Compiled = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ bundle: Schema.Struct({ mainModule: Schema.String }) }),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({ _tag: Schema.String, stage: Schema.optional(Schema.String) }),
  }),
]);

const compile = (index: string) =>
  Effect.gen(function* () {
    const { origin } = yield* AppBuildsHost;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(origin).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          files: [{ path: "index.ts", content: index }, appsManifest],
        }),
      ),
    );
    return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Compiled)));
  }).pipe(Effect.orDie);

const appsWorkerUpload = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
  const outdir = yield* fs.makeTempDirectoryScoped({ prefix: "executor-apps-upload-" });
  const exit = yield* processes.exitCode(
    ChildProcess.make("bunx", ["wrangler", "deploy", "--dry-run", "--outdir", outdir], {
      cwd: "apps/hosted/cloudflare/apps-worker",
      extendEnv: true,
    }),
  );
  expect(exit).toBe(0);
  return yield* fs.readDirectory(outdir);
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie);

layer(appBuildsHost, { excludeTestServices: true })("Cloudflare app builds", (it) => {
  it.effect("the app host Worker uploads no compiler", () =>
    Effect.gen(function* () {
      const files = yield* appsWorkerUpload;
      expect(files.filter((file) => file.endsWith(".wasm"))).toEqual([]);
    }),
  );

  it.effect("the app host builds an app in the builds Worker", () =>
    Effect.gen(function* () {
      const built = yield* compile(`import { defineApp, query, object, router } from "apps";
export default defineApp({}, {tools: router({
  inspect: query({ description: "Read the build", input: object({}) }, async () => "built"),
})});`);
      expect(built.ok).toBe(true);
    }),
  );

  it.effect("a build failure comes back typed through both Workers", () =>
    Effect.gen(function* () {
      const failed = yield* compile("export default {");
      expect(failed).toMatchObject({
        ok: false,
        error: { _tag: "RuntimeBuildFailed", stage: "compile" },
      });
    }),
  );
});
