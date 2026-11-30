import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKS = [
  { file: "GLOSSARY.md", what: "shared core", start: "<!-- glossary-core:start -->", end: "<!-- glossary-core:end -->", sha256: "3e8a5f6f3b7e718e9a6ae20e8b9ac3fa50b7475f2d95a9035844eecf749a5116" },
  { file: "CLAUDE.md", what: "shared rules", start: "<!-- shared-rules:start -->", end: "<!-- shared-rules:end -->", sha256: "3f5a71a1458c83906bfe6e9b589bef6f20877e46b7b728bb43c1e0c95adc2c09" },
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let failed = false;
for (const { file, what, start, end, sha256 } of BLOCKS) {
  const text = readFileSync(resolve(root, file), "utf8");
  const a = start ? text.indexOf(start) : 0;
  const b = end ? text.indexOf(end) : text.length;
  if (a < 0 || b < a) {
    console.error(`${file} has no ${what} between ${start} and ${end}.`);
    failed = true;
    continue;
  }
  const got = createHash("sha256").update(text.slice(a, b + (end?.length ?? 0)), "utf8").digest("hex");
  if (got !== sha256) {
    console.error(
      `${file}'s ${what} differs from the Trifecta master (sha256 ${got}, expected ${sha256}). ` +
        `Change it in wiki_mcp/${file} and run \`npm run glossary:sync\` there; never edit it in a copy.`,
    );
    failed = true;
  }
}
if (failed) process.exit(1);
