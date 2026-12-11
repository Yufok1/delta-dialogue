# Delta Dialogue: notes for coding agents

Delta Dialogue is being rebuilt in Node as a local app. It seats Claude Code,
Codex, Kilo and Antigravity (agy) on one council, and it is growing into a
"coding factory": plan, build, test, cross-review, then a human approves the merge.

## Rules
- Work only inside this folder. Never edit `../Delta_Dialogue-main/`, which is
  the old Python version and is kept as a read-only reference.
- Node 22 with no npm dependencies. Use only CommonJS and the standard library.
- Run `npm test` after every change. All tests must pass.
- Never use or contact OpenRouter. Block `openrouter/*` model IDs, and use
  explicit `kilo/...` IDs for Kilo.
- Don't commit, push, install global packages, or change any CLI's config files.
- Keep the MIT notice for code adapted from wow-ai (see THIRD_PARTY_NOTICES.md).
- Keep each change small and say what you changed and why.

## Layout
- `server/providers/`: runs each CLI headless and parses its JSON stream.
  `index.js` exposes `runTurn`, `status`, `openSignIn` and `listModels`.
- `server/council.js`, `server/commands.js`: the talk-only council loop.
- `server/factory/`: the coding factory (router, worktrees and merge queue,
  pipeline, SQLite pool and audit store, pool MCP server).
- `server/http.js` + `public/`: the local web app (`npm start`).
- `scripts/smoke.js`: live test that each CLI answers and remembers.
- `scripts/status.js`: shows installed and signed-in state, and offers
  `--sign-in <id>`.
- `scripts/workhorse.js`: hands a job to agy, with a live log window.
- `test/`: offline unit tests (`npm test`).
- `data/` is git-ignored: council logs (`data/councils/`), factory data,
  workhorse logs and task files.
- Council seats and the smoke test run outside this repo
  (`server/providers/workspace.js`), so they never read this file. Keep it
  that way: a seat started inside the repo gets these notes as hidden context.

## Status (2026-12-09)
- Step 1 is done: all four providers answer and resume sessions in the live
  smoke test.
- Coding Factory Milestone v0.1 is built and reviewed (`server/factory/`).
  The design is in `../reports/Multi agent coding factory design.md`, and the
  notes behind it are in `../research_notes/Multi agent coding factory design/`.
- Factory git calls are async (`server/factory/worktrees.js`). Don't add
  `spawnSync` to server code: it freezes the UI.
- No time limits and no shortening of anything an agent or the user sees.
  If something can't fit, fail with a message that says so.

See HANDOFF.md for what to do next.
