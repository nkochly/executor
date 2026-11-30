---
name: security-scan
description: On-demand deep security scan of this repo or of a branch's changes against the Trifecta security guidance, filing findings as beta Muster tasks. Use only when Nathan or a task asks for a security scan.
---

# Security scan

Run only when asked; nothing schedules it. It complements the security-guidance plugin, which checks each commit, and N28, which attacks the running services.

1. Read `.claude/claude-security-guidance.md` and this repo's `REVIEW.md`; they are what the scan checks against.
2. Pick the scope you were given: the whole repo, a folder, or the branch's changes (`git diff origin/<default branch>...HEAD`). For a branch, run the built-in `/security-review` first.
3. For a whole repo or folder, read it area by area (routes and sign-in, tool wrappers, Durable Object boundaries, outbound fetches, anything rendering server text, workflows) and check each rule of the guidance. Read callers and sanitizers before calling something a finding.
4. Keep only findings you can show: the file and line, the input that reaches it, and what goes wrong. Drop anything a test or CI check in this repo already holds.
5. File each finding as one beta Muster task (Executor app `muster-beta`, `create_task`) titled `Security: <what>`, with the evidence and the fix you propose. Never quote a secret or token in the task.
6. Reply with the count, one line per task, and what you checked and found clean.
