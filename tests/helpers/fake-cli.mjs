// Shared fake-CLI test seam with scrubbed PATH (no ambient codex/claude/opencode).
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';

export function setInstallerEnv(home) {
  for (const key of Object.keys(process.env)) if (/^(GIT_|DEBATE|DELEGATE_|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    XDG_CONFIG_HOME: path.join(home, '.config'), DEBATE_HOME: path.join(home, 'state'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: path.join(home, 'bin'),
  });
}

export const fakeChild = respond => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.calls = [];
  child.stdin = { write: line => {
    const message = JSON.parse(line);
    child.calls.push(message);
    const reply = respond(message);
    if (!reply) return;
    const bytes = Buffer.from(`${JSON.stringify(reply)}\n`), split = bytes.indexOf('é') + 1;
    queueMicrotask(() => { child.stdout.write(bytes.subarray(0, split)); child.stdout.write(bytes.subarray(split)); });
  } };
  child.kill = () => { child.killed = true; };
  return child;
};

/** A stand-in CLI that says nothing about its saved model, unless its script answers that itself. */
export function withoutDefaults(source) {
  if (/app-server|hooks\/list|\/model|no-session-persistence/.test(source)) return source;
  const [shebang, ...rest] = source.split('\n');
  const guard = /node/.test(shebang) ? "if (process.argv[2] === 'app-server' || ['/model', '--no-session-persistence'].some(arg => process.argv.includes(arg))) process.exit(2);" : 'case "$*" in app-server*|*/model*|*--no-session-persistence*) exit 2 ;; esac';
  return [shebang, guard, ...rest].join('\n');
}

/**
 * Create a scrubbed bin/ directory containing only essential POSIX tools (git, sh, env, node)
 * plus any requested fake reviewer CLIs (codex, claude, opencode) written from script strings.
 */
export function makeFakeBin(dir, scripts = {}) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const tool of ['git', 'sh', 'bash', 'env']) {
    const dest = path.join(binDir, tool);
    if (fs.existsSync(dest)) continue;
    const found = spawnSync('which', [tool], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) {
      fs.symlinkSync(found.stdout.trim(), dest);
    }
  }
  const nodeDest = path.join(binDir, 'node');
  if (!fs.existsSync(nodeDest)) fs.symlinkSync(process.execPath, nodeDest);
  for (const [name, source] of Object.entries(scripts)) {
    const target = path.join(binDir, name);
    fs.writeFileSync(target, ['claude', 'codex', 'agy'].includes(name) ? withoutDefaults(source) : source, { mode: 0o755 });
  }
  return binDir;
}

/** Write a native cross-agent-review.config.v1 file under `<xdg>/cross-agent-review/config.json`. */
export function writeCrossDebateConfig(xdgDir, doc) {
  const file = path.join(xdgDir, 'cross-agent-review', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 'cross-agent-review.config.v1', ...doc }, null, 2));
  return file;
}
