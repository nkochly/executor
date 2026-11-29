import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

const here = dirname(fileURLToPath(import.meta.url));
const appsWorker = join(here, "../apps-worker");
const deployed = unstable_readConfig({ config: join(appsWorker, "wrangler.jsonc") });
const scratch = await mkdtemp(join(tmpdir(), "executor-app-builds-"));
const driver = join(scratch, "driver.json");
await writeFile(
  driver,
  JSON.stringify({
    name: "app-builds-driver",
    main: join(here, "../fixture/app-builds.ts"),
    compatibility_date: deployed.compatibility_date,
    compatibility_flags: deployed.compatibility_flags,
    services: [{ binding: "APPS", service: deployed.name }],
  }),
);

const port = await new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() =>
      typeof address === "object" && address !== null
        ? resolve(address.port)
        : reject(new Error("No free port")),
    );
  });
});

const dev = spawn(
  "bunx",
  [
    "wrangler",
    "dev",
    "-c",
    driver,
    "-c",
    "wrangler.jsonc",
    "-c",
    "../builds-worker/wrangler.jsonc",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    "0",
    "--persist-to",
    scratch,
  ],
  { cwd: appsWorker, stdio: ["ignore", "pipe", "inherit"] },
);
dev.stdout.on("data", (chunk: Buffer) => {
  if (chunk.toString().includes("Ready on"))
    process.stdout.write(`listening http://127.0.0.1:${port}\n`);
});
dev.on("exit", (code) => process.exit(code ?? 1));

const stop = async () => {
  dev.kill("SIGTERM");
  await rm(scratch, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
