'use strict';
// Where council seats and the smoke test run: an empty folder outside every
// project. Claude, Codex, Kilo and agy load instruction files (AGENTS.md,
// CLAUDE.md, GEMINI.md) from the folder they start in and the folders above it,
// so a seat started inside this repo would read Delta Dialogue's own notes for
// coding agents as hidden context, and send them to whatever model it uses.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Files a CLI may load as instructions, plus `.git` (a repo root makes the
// CLIs treat the whole repo as the project).
const INSTRUCTION_FILES = ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md', '.git'];

function talkWorkspace(env = process.env) {
  if (env.DELTA_TALK_WORKSPACE) return path.resolve(env.DELTA_TALK_WORKSPACE);
  const base = process.platform === 'win32'
    ? (env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'))
    : (env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'));
  return path.join(base, 'DeltaDialogue', 'council');
}

// The instruction files and repo roots a CLI started in `dir` could pick up.
function inheritedContext(dir) {
  const found = [];
  let d = path.resolve(dir);
  for (;;) {
    for (const name of INSTRUCTION_FILES) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) found.push(p);
    }
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return found;
}

// Where the coding factory's agents work: the worktrees they edit and the
// merge candidate the reviewer reads. Outside every project for the same
// reason as the council's folder: a worktree under this repo's data/ folder
// would let a CLI load Delta Dialogue's own AGENTS.md as instructions.
function factoryWorkDir(env = process.env) {
  if (env.DELTA_FACTORY_WORK_DIR) return path.resolve(env.DELTA_FACTORY_WORK_DIR);
  return path.join(path.dirname(talkWorkspace({ ...env, DELTA_TALK_WORKSPACE: '' })), 'factory-work');
}

const TALK_WORKSPACE = talkWorkspace();

module.exports = { TALK_WORKSPACE, talkWorkspace, factoryWorkDir, inheritedContext, INSTRUCTION_FILES };
