# Delta Dialogue

A council of AI agents talking to each other: Claude, Codex, Kilo and Google
Antigravity, through the CLIs you already have installed and signed in to.
Any provider can sit at the table more than once, each seat with its own model
and persona. Through Kilo that includes its free models.

This is a rebuild of the original Tkinter/Ollama version (kept, untouched, in
`../Delta_Dialogue-main/` for reference).

## Status

Council Browser UI and Coding Factory Milestone v0.1 are implemented with zero npm dependencies:

- [x] Run any of the four CLIs headless, with web research only in council mode, and read its reply
- [x] Session memory: each seat resumes its own conversation
- [x] Sign-in: opens the provider's own login window
- [x] Council loop: rounds, turn order, who hears what, self-chosen personas
- [x] Browser UI: Council Chamber + Coding Factory v0.1 control plane (`npm start`)
- [x] Report board, discourse commands (`REFRAME`, `SPLIT`, `YIELD`, `NODE`, `ELEVATE`, `CONVERGE`, `ANALYZE`, `STACK`, `CLEAR`)
- [x] Talk with the seats in plain words, before a discussion, during one and after it. Your message goes round the table like a round of the discussion: the first seat answers, the next sees your message and that answer, and so on. Start with `@seat-name` to talk to one seat. During a discussion your round starts when the seat that is speaking finishes, then the discussion carries on. Commands still work when written as one (`REFRAME: ...`, `/split`).
- [x] Coding Factory Milestone v0.1: isolated git worktrees, SQLite WAL+FTS5/JSONL pool & audit trail over localhost HTTP MCP, blind review, serial merge queue, human approve/reject squash-merge gate
- [x] Model pickers for every council seat and factory role (planner, both builders, reviewer). The lists come from each CLI: `agy models`, `kilo models kilo --verbose`, Codex's own model cache, and Claude's model names. You can also type any ID.
- [x] Thinking level for every seat and role. Each menu offers only the levels that model accepts: Claude's and agy's `--effort`, Codex's `model_reasoning_effort` (per model, from its cache) and Kilo's `--variant` (per model, from `kilo models kilo --verbose`).
- [x] Every council is saved as it happens in `data/councils/<id>.jsonl`: each reply with its CLI, model, thinking level and timing, plus failed turns. Past discussions can be reopened from the Council tab.
- [x] No time limits: a turn or test command runs until it finishes or you click Stop.
- [x] Nothing is shortened: agents get whole prompts, diffs, test output and pool entries, and you see whole replies, errors and logs. Prompts go to every CLI on stdin. Builder prompts start with the assigned task and keep it on retries. For oversized Antigravity builder prompts, the complete background and retry output are available in a temporary worktree file. If the task card itself is too large, the factory reports the limit.
- [x] Factory runs are saved in `data/factory/runs/`. A run waiting for approval survives a restart, and leftovers from runs that died are cleaned up at startup.
- [x] Patterns that make tests pass without fixing the code (a skipped test, `process.exit(0)`, `assert(true)`, a Python `__eq__` override) fail a builder's attempt when they are in a test file, and are shown as warnings to the reviewer and at approval when they are anywhere else, where they can be normal code. Any mention of OpenRouter fails everywhere.
- [x] When one builder fails, the other builder's work that passed its own check is kept. **Retry failed tasks** runs the failed task again on the same plan and settings and builds only what failed, as long as the repo hasn't moved on.

## Requirements

- Node.js 22.13 or newer (the factory's pool uses `node:sqlite`, which needs no flag from 22.13 on)
- Whichever of these CLIs you want to seat, installed and signed in:
  - Claude Code (`claude`)
  - OpenAI Codex (`npm install -g @openai/codex`)
  - Kilo (`npm install -g @kilocode/cli`)
  - Google Antigravity (`agy`)

No npm packages are needed.

## Try it

```
npm start                         # launch the Browser UI at http://127.0.0.1:3847
npm run status                    # which CLIs are installed / signed in
npm run status -- --sign-in kilo  # open a provider's sign-in window
npm run smoke                     # two live test prompts per provider
npm run smoke -- kilo --kilo-model kilo/google/gemma-4-31b-it:free
npm test                          # offline + local git unit/integration tests
```

## Safety

- Council members can research on the web, but can't change files, run
  commands or code, or use plugins and MCP servers. A council can be given one
  folder to read (Folder field): Claude, Kilo and Antigravity seats can then
  open and search its files, and Codex can't (its only file tool is its shell).
  Whatever they read goes to their AI providers.
  - With a folder, Claude runs with `--restricted --add-dir <folder>` and
    `Read,Glob,Grep` added; Kilo's agent may read only that outside folder;
    Antigravity gets `--add-dir <folder>`, may read files, and
    `allowNonWorkspaceAccess` is off for the run.
  - Claude gets only `WebSearch` and `WebFetch`, and no MCP servers.
  - Kilo's process-local agent allows only `websearch` and `webfetch`.
  - Codex keeps its built-in web search. Its plugins, apps, computer use,
    browser use, shell and every MCP server in your `config.toml` are switched
    off for each run with its own flags (the file is never changed). It runs
    in its read-only sandbox.
  - Antigravity's commands, file reads and writes, MCP tools, `execute_url`
    and `download_url` are denied.
  Factory builders keep their file tools, but Codex and Antigravity builders
  also lose plugins, computer and browser use, your MCP servers and downloads.
  Claude, Codex and Kilo factory agents get one MCP server, the factory's own
  pool. Antigravity agents get none: agy ranks a deny above an allow, so it
  can't allow the pool while denying every other server.
  All of them run in an empty folder outside every project
  (`%LOCALAPPDATA%\DeltaDialogue\council` on Windows; set
  `DELTA_TALK_WORKSPACE` to change it). The CLIs load `AGENTS.md`, `CLAUDE.md`
  and `GEMINI.md` from the folder they start in and the folders above it, so
  a seat started inside a repo would read that repo's notes and send them to
  its model. If the folder can see such a file, the council shows a warning.
- OpenRouter is never contacted. Its models are refused, and every Kilo run has
  the provider disabled and `OPENROUTER_API_KEY` removed from its environment.
- Your CLI config files are never changed, and credentials are never read:
  each CLI handles its own sign-in.
- The app's API only answers its own page. Requests from other websites, or
  with a foreign `Host` header (DNS rebinding), are refused, and anything that
  changes state must be sent as JSON.
- Coding Factory: agents work in the factory's own clone of your repo under
  `data/factory/repos/`, in worktrees kept outside this app (in
  `%LOCALAPPDATA%\DeltaDialogue\factory-work`, or
  `~/.local/state/DeltaDialogue/factory-work`; set `DELTA_FACTORY_WORK_DIR`
  to move it), so Delta Dialogue's own AGENTS.md never reaches them. Your repo changes only when you click Approve, and
  only if it is still on the branch and commit the run started from.
  Otherwise the merge is refused and nothing is touched.
- Factory builders, the test command and the reviewer's repro commands run on
  your own machine with your user's rights; Windows 10 Home gives them no
  sandbox. Only point the factory at repos you would let these agents edit.
  The design report recommends running it under a separate low-privilege
  Windows account.
- Kilo free and auto-routed models (`:free`, `kilo/kilo-auto/...`) are only
  allowed on repos marked Public, and `kilo-auto/free` is blocked everywhere.

## Credits

The provider plumbing is adapted from the WoWAI bridge in Goblin Eye
(MIT, based on chelinho139/wow-ai). See `THIRD_PARTY_NOTICES.md`.
