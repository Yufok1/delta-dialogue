# Handoff (2026-12-09, evening)

Antigravity built Coding Factory Milestone v0.1 this afternoon (worktrees,
merge queue, pool, MCP server, UI). Claude then reviewed it and fixed the holes
listed below. `npm test` passes (39 tests).

To continue with Antigravity, open a terminal in this folder, run `agy`, and say:

> Read AGENTS.md and HANDOFF.md, then do the next unchecked task. Stop after each
> task and show me what changed.

## Fixed in the review
- **Merge into the real repo.** It merged onto whatever branch was checked out,
  and a conflict left conflict markers behind. It now merges only onto the
  branch and commit the run started from, and rolls back on any failure.
- **Any website could drive the API.** This includes starting a run whose test
  command runs in a shell. The server now checks `Host`, `Origin` and
  `Sec-Fetch-Site`, and requires JSON for writes.
- **The reviewer saw only builder 1's worktree.** It now reviews, and runs its
  repro commands in, the merged candidate.
- **An empty diff still reached "awaiting approval"** (the pvpassist run). It
  now ends as `no_changes`.
- **Thrown errors, aborts and failed builders leaked worktrees and branches.**
  Every exit path now cleans up. Builders run under `Promise.allSettled`.
- **Synchronous git froze the whole server**, and the UI with it, during clones
  and merges. All git calls are now async, with one lock per factory clone.
- **One clone was shared across all source repos.** Each source now gets its
  own clone in `data/factory/repos/<name>-<hash>`.
- **Model selection.** The factory had none, Kilo was missing from Builder 2
  and the planner, and there was no reviewer picker. Every council seat and
  factory role now has a model picker fed by `/api/models`.
- **`kilo/kilo-auto/free` was not blocked** because of the `kilo/` prefix.
- **Kilo builders were told "you have no tools"**, and Kilo reviewers could not
  read files. Claude reviewers no longer get `Bash`.
- **A restart lost runs**, including one awaiting approval, and orphaned its
  worktrees. Runs are now saved to `data/factory/runs/` and restored, and
  orphans are swept at startup.
- **The UI hid agent errors**, and a crashed run showed "running" forever.
- **Token config files were never deleted**, and streamed text was stored
  hundreds of times per reply.
- **`npm test` failed at random** because the HTTP test's timeout was too short.
- **Council seats read this repo's AGENTS.md.** They ran in `data/workspace`,
  inside the repo, so the CLIs loaded the project notes as hidden context:
  seats drifted into this codebase and invented details about it. Seats now
  run outside every project (`server/providers/workspace.js`).
- **No council log, and no thinking levels.** Councils are now saved to
  `data/councils/` and can be reopened. Every seat and role has a Thinking
  menu that offers only the levels its model accepts.
- **Time limits and shortened text.** Turns were cut off after 5 minutes and
  test commands after 2. Agents got shortened prompts, diffs, test output and
  pool entries, and the UI showed shortened replies, errors and logs. All of
  that is gone; Stop now also kills a running test command. Rule for new code:
  no time limits and no shortening; if something can't fit, fail and say so.

## Tasks, in order
- [x] **1. Connect every agent to the pool.** *(Done: Codex via `-c mcp_servers.delta_pool.*` + `POOL_AGENT_TOKEN` env var, Kilo via `KILO_CONFIG_CONTENT` `mcp` block, Antigravity via process-local `--settings` `mcpServers` — verify exact `agy` `--settings` MCP key on Windows)* Only Claude gets the MCP config
  today. Codex can take `-c mcp_servers.<name>.url=...` on the command line,
  and Kilo can take an `mcp` block in `KILO_CONFIG_CONTENT`. Check how agy can.
  Don't edit any CLI's config files.
- [x] **2. Quota fallback.** *(Done: planner & builders retry once on `DEFAULT_FACTORY_ROLES.fallback` after `validateRoute`, emitting `quota_fallback`)* `classifyQuotaError` results are only logged.
  When a builder or the planner hits a quota limit, retry once on
  `DEFAULT_FACTORY_ROLES.fallback` and say so in the log.
- [x] **3. Bogus blockers.** *(Done: `reproCmd` is validated against `validateShellCommand`, run against both candidate and a `baseSha` control worktree, pre-existing failures are downgraded, and verified regressions still forward to the human gate marked blocking instead of discarding work)* A reviewer can block a run with any command that
  fails (even `exit 1`), and the run's work is thrown away. Consider running
  the repro against the base commit too, and sending the run to the human
  gate with the finding marked, instead of discarding it.
- [ ] **4. Isolation (needs the user).** Builders and test commands run
  unsandboxed as the user. The report recommends a separate low-privilege
  Windows account. Plan it with the user; don't change system settings.

## Notes
- `data/factory/repo` is the old shared clone (pvpassist). Nothing uses it any
  more; its leftover worktree and branches are swept on the next `npm start`,
  and the folder itself can be deleted.
- `data/workspace` was the old council folder. Nothing uses it any more, and
  it can be deleted.

## Handy commands
- `npm start`: the app at http://127.0.0.1:3847
- `npm test`: offline tests
- `npm run status`: which CLIs are installed and signed in
- `npm run smoke -- agy`: live test of one provider

## Added in 2026-12-10 pass
- **Live Collective Report canvas (Council Report tab):** Every council gets a per-session Collective Report persisted to `data/reports/<id>.json` + `.md` and logged in `data/councils/<id>.jsonl`. Each seat sees the current report on its turn and can optionally append a fenced ```` ```report-patch ```` JSON block to upsert/remove sections as an aside; the patch is stripped from the spoken chat bubble (replaced with a clickable badge), and the Report tab updates live over SSE with inline edit, section locking, and revision history / 1-click revert.
- **Audit fixes:** Locked down LLM-emitted `task.verifyCmd` and `finding.reproCmd` via `validateShellCommand`; restricted `pool.dispute` retractions/supersessions on `verified` entries to verifier roles (or original author); streamed command stdout/stderr to per-run log files under `data/factory/logs/<runId>/`.
