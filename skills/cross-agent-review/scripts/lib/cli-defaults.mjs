// "CLI default" is the model and effort you chose in the CLI itself, for example with /model. Only when you chose none
// is it the provider's own default, which can be a much lower effort.
// Codex and Antigravity reviewers run without your settings folder, so your choice is read first and passed on.
// Claude Code reviewers load your settings themselves, and OpenCode always needs a model.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_MODEL_EFFORT } from './config.mjs';
import { SAFE_CLAUDE_MODEL, SAFE_SHELL_MODEL } from './runner.mjs';
import { CLAUDE_QUERY, CODEX_APP_SERVER, CODEX_INITIALIZE, askCli } from './model-catalog.mjs';

// agy runs the hooks and MCP servers of the repository it starts in, so it is never asked in the one under review.
const cwd = path.dirname(fileURLToPath(import.meta.url));
const TIMEOUT_MS = 10_000;

/** What config.toml and managed settings add up to. Without a `cwd` parameter, Codex leaves the project's settings out. */
function codexDefaults({ env, spawnImpl }) {
  return askCli('codex', CODEX_APP_SERVER, CODEX_INITIALIZE, (message, send) => {
    if (message.error) throw new Error(message.error.message);
    if (message.id === 1) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'config/read', params: { includeLayers: false } });
    }
    if (message.id !== 2) return null;
    const { model, model_reasoning_effort: effort, model_provider: provider } = message.result.config;
    // A reviewer does not load a provider that config.toml defines, and no other provider knows its model names.
    return provider && provider !== 'openai' ? {} : { model, effort };
  }, null, { env, cwd, spawnImpl, timeout: TIMEOUT_MS });
}

/** The model and effort that a new Claude Code session starts with, after your settings. No turn starts. */
function claudeDefaults({ env, spawnImpl }) {
  const ask = (id, subtype) => ({ type: 'control_request', request_id: id, request: { subtype } });
  return askCli('claude', CLAUDE_QUERY, ask('start', 'initialize'), ({ type, response }, send) => {
    if (type !== 'control_response') return null;
    if (response.request_id === 'start') { send(ask('settings', 'get_settings')); return null; }
    const { model, effort } = response.response.applied;
    return { model, effort };
  }, null, { env, cwd, spawnImpl, timeout: TIMEOUT_MS });
}

/** The model saved with /model, whose name includes the effort. agy answers this command itself, without a model. */
function agyDefaults({ env, execImpl = execFile }) {
  return new Promise(resolve => {
    const child = execImpl('agy', ['-p', '/model', '--output-format', 'json'], { encoding: 'utf8', timeout: TIMEOUT_MS, killSignal: 'SIGKILL', env, cwd }, (error, stdout) => {
      try { resolve(error ? null : { model: JSON.parse(stdout).command.data.id }); } catch { resolve(null); }
    });
    child?.stdin?.end();
  });
}

const readers = { claude: claudeDefaults, codex: codexDefaults, agy: agyDefaults };

/** The { model, effort } you chose in a CLI, without what you did not choose, or null when the CLI does not say. */
export async function cliDefaults(cli, options = {}) {
  const saved = await readers[cli](options);
  if (!saved) return null;
  const chosen = Object.entries(saved).filter(([, value]) => value !== null && value !== undefined && value !== '');
  const safe = cli === 'claude' ? SAFE_CLAUDE_MODEL : SAFE_SHELL_MODEL;
  return chosen.every(([, value]) => typeof value === 'string' && safe.test(value)) ? Object.fromEntries(chosen) : null;
}

/** Whether `dials` leave nothing to the CLI. An Antigravity model without an effort uses the model's own. */
export const hasOwnDials = (cli, dials) => Boolean(dials.model && (dials.effort || cli === 'agy'));

/** The part of `dials` that is left to `cli`, from what is saved there. Only agy's saved names include an effort. */
export function fromSaved(cli, dials, { model, effort }) {
  return {
    ...(model && !dials.model ? { model: cli === 'agy' && dials.effort ? model.replace(AGY_MODEL_EFFORT, '') : model } : {}),
    ...(effort && !dials.effort ? { effort } : {}),
  };
}

/**
 * Fill in what `dials` leave to the CLI. `cliDefaults` is what was filled in, or null when the CLI did not say and the
 * reviewer runs on the provider's default. Only a run in the foreground says so: the log of a background worker can be
 * inside the checkout, where another reviewer's read-only check would take the new line for an edit.
 */
export async function withCliDefaults(cli, dials = {}, options = {}) {
  if (!['codex', 'agy'].includes(cli) || hasOwnDials(cli, dials)) return { dials };
  const saved = await cliDefaults(cli, options);
  if (!saved) {
    if (options.inheritStderr) process.stderr.write(`${cli}: could not read the model you chose in it, so this reviewer uses the provider's default\n`);
    return { dials, cliDefaults: null };
  }
  const added = fromSaved(cli, dials, saved);
  return { dials: { ...dials, ...added }, cliDefaults: added };
}
