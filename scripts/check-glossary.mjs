import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKS = [
  { file: "GLOSSARY.md", what: "shared core", start: "<!-- glossary-core:start -->", end: "<!-- glossary-core:end -->", sha256: "09519a4bceec72567b8424f59b406bd23c2143e5282aa372f4e69d1d9e95ad6f" },
  { file: "CLAUDE.md", what: "shared rules", start: "<!-- shared-rules:start -->", end: "<!-- shared-rules:end -->", sha256: "f8100fd7d976a3dc7f7cba49fe2b1814949636395c226f545b6e4982189b7f4d" },
  { file: ".claude/claude-security-guidance.md", what: "security guidance file", sha256: "7e70d69e4c2a7dc0dd0ec7b7febae6a773d7bc67fcc8e29a7f456f014261145c" },
  { file: ".claude/security-patterns.json", what: "security guidance file", sha256: "a8bcb58d73cd7de8e2d8f27c00447cff5a2a27724c501338f4e54c39ff61b0d5" },
  { file: ".claude/skills/security-scan/SKILL.md", what: "security guidance file", sha256: "2798246315b43db59e70eda8e8517674d5d4ad1d478cf471b15617635cb7037d" },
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
