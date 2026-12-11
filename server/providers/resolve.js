'use strict';
// Finds each provider CLI's executable.
//
// Ported from wow-ai/bridge/agents.js (MIT: chelinho139/wow-ai, with Goblin Eye
// changes). See THIRD_PARTY_NOTICES.md.
//
// npm installs Windows launchers as .cmd shims. Node can't spawn those directly,
// and cmd.exe would mangle prompts that contain % or quotes. So the shim is read,
// and the script it points at is run with this Node (or the package's native
// binary, when one sits next to it).

const fs = require('fs');
const os = require('os');
const path = require('path');

const exists = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const home = () => process.env.HOME || process.env.USERPROFILE || os.homedir();

function pathDirs() {
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = String(process.env.PATH || '').split(sep).filter(Boolean);
  if (process.platform === 'win32' && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  return dirs;
}

function fromPath(p) {
  if (/\.(c|m)?js$/i.test(p)) return { file: process.execPath, args: [p], found: exists(p) };
  return { file: p, args: [], found: exists(p) };
}

// Where a package's platform binary would be, relative to its launcher script.
function nativeNextTo(script, spec) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkg = path.resolve(path.dirname(script), '..'); // node_modules/@scope/name
  const scope = path.dirname(pkg);
  if (spec.npmPackage === '@openai/codex') {
    return [
      path.join(scope, `codex-win32-${arch}`, 'vendor', triple, 'bin', 'codex.exe'),
      path.join(pkg, 'vendor', triple, 'bin', 'codex.exe'),
      path.join(pkg, 'vendor', triple, 'codex', 'codex.exe'),
    ];
  }
  return [];
}

function unwrapShim(shim, spec) {
  let src;
  try { src = fs.readFileSync(shim, 'utf8'); } catch { return null; }
  // npm shims mention "%dp0%\node.exe" before the launcher: skip that one.
  const m = [...src.matchAll(/"%~?dp0%?\\([^"]+)"/g)].find(x => !/(^|\\)node\.exe$/i.test(x[1]));
  if (!m) return null;
  const script = path.resolve(path.dirname(shim), m[1].split('\\').join(path.sep));
  if (!exists(script)) return null;
  for (const exe of nativeNextTo(script, spec)) if (exists(exe)) return { file: exe, args: [], found: true };
  if (/\.exe$/i.test(script)) return { file: script, args: [], found: true };
  return { file: process.execPath, args: [script], found: true };
}

// { file, args, found, note }: what to spawn for a provider, and whether it exists.
// `override` is an explicit path from the settings, if the user set one.
function resolveCommand(spec, override) {
  if (override) {
    if (/\.(cmd|bat)$/i.test(override)) {
      return unwrapShim(override, spec) || { file: override, args: [], found: false, note: `could not unwrap ${override}` };
    }
    const r = fromPath(override);
    if (!r.found) r.note = `${override} does not exist`;
    return r;
  }
  if (spec.envPath && process.env[spec.envPath]) {
    const p = process.env[spec.envPath];
    const r = /\.(cmd|bat)$/i.test(p) ? unwrapShim(p, spec) : fromPath(p);
    if (r && r.found) return r;
  }
  if (process.platform !== 'win32') {
    for (const p of spec.posixPaths()) if (exists(p)) return { file: p, args: [], found: true };
    const dir = pathDirs().find(d => exists(path.join(d, spec.command)));
    return dir ? { file: path.join(dir, spec.command), args: [], found: true }
      : { file: spec.command, args: [], found: false, note: spec.install };
  }
  for (const p of spec.windowsPaths()) if (exists(p)) return { file: p, args: [], found: true };
  const dirs = pathDirs();
  for (const d of dirs) {
    const exe = path.join(d, spec.command + '.exe');
    if (exists(exe)) return { file: exe, args: [], found: true };
  }
  for (const d of dirs) {
    const shim = path.join(d, spec.command + '.cmd');
    if (exists(shim)) { const r = unwrapShim(shim, spec); if (r) return r; }
  }
  return { file: spec.command + '.exe', args: [], found: false, note: spec.install };
}

module.exports = { resolveCommand, unwrapShim, nativeNextTo, home };
