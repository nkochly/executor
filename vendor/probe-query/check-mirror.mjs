import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIGESTS = {
  "probe-query.ts": "7c4433b6ef88f4e8c4e6b1cf4b0acdb6792e7a7af56cae6340e4cfdaddbd815e"
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "src");
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const present = walk(root).map((p) => relative(root, p).split("\\").join("/")).sort();
let failed = false;
for (const file of present) if (!(file in DIGESTS)) { console.error(`vendor/probe-query/src/${file} is not in its copy of record (common packages/probe-query/src). Change it in common and run \`npm run sync\` there.`); failed = true; }
for (const [file, want] of Object.entries(DIGESTS)) {
  let got;
  try { got = createHash("sha256").update(readFileSync(join(root, file), "utf8"), "utf8").digest("hex"); } catch { got = "missing"; }
  if (got !== want) {
    console.error(`vendor/probe-query/src/${file} differs from its copy of record in common packages/probe-query/src (sha256 ${got}, expected ${want}). Change it in common and run \`npm run sync\` there.`);
    failed = true;
  }
}
if (failed) process.exit(1);
