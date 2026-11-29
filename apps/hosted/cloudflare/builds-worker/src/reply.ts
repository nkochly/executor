import { type Effect, Schema } from "effect";
import {
  CodeFiles,
  RuntimeAppsDependencyMissing,
  RuntimeBuildFailed,
  RuntimeProtocolUnsupported,
} from "@executor-js/sdk/core";
import type { compileWorkerApp } from "@executor-js/sdk/workerd/build";

export const AppBuildRequest = Schema.Struct({
  files: CodeFiles,
  registry: Schema.optional(Schema.String),
  public: Schema.Array(Schema.String),
});
export type AppBuildRequest = typeof AppBuildRequest.Type;

export const AppBuildFailure = Schema.Union([
  RuntimeBuildFailed,
  RuntimeProtocolUnsupported,
  RuntimeAppsDependencyMissing,
]);

export type CompiledApp = Effect.Success<ReturnType<typeof compileWorkerApp>>;

export type AppBuildReply =
  | { readonly ok: true; readonly value: CompiledApp }
  | { readonly ok: false; readonly error: typeof AppBuildFailure.Encoded };

export interface AppBuilds {
  compile(request: typeof AppBuildRequest.Encoded): Promise<AppBuildReply>;
}
