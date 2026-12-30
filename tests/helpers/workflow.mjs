// Offline workflow tests for the plan, code and hook commands. No network, no model CLIs: relays are only reached
// through a PATH that lacks codex/claude, so they fail fast with *_unavailable. Run: node --test tests/*.test.mjs
import { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { git as gitc, makeRepo as seedRepo } from './repo.mjs';
import { makeFakeBin } from './fake-cli.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIX = path.join(HERE, 'fixtures');
export const SKILL = path.resolve(HERE, '..', 'skills', 'cross-agent-review');
export const SCRIPTS = path.join(SKILL, 'scripts');
export const CLI = path.join(SCRIPTS, 'debate.mjs');
export const SCRATCH = fs.mkdtempSync(path.join(process.env.DEBATE_TEST_SCRATCH || os.tmpdir(), 'debate-test-'));
export const HOME = path.join(SCRATCH, 'home');
export const XDG = path.join(SCRATCH, 'xdg');

// Scratch homes and lane config, isolated Git config, no codex/claude on PATH.
process.env.HOME = path.join(SCRATCH, 'user-home');
fs.mkdirSync(process.env.HOME, { recursive: true });
for (const name of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', ...Object.keys(process.env).filter(key => /^(T3CODE|ORCA)_/.test(key))]) delete process.env[name];
process.env.DEBATE_HOME = HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';
delete process.env.DEBATE_CHILD;
delete process.env.DEBATE;
fs.mkdirSync(path.join(XDG, 'cross-agent-review'), { recursive: true });
fs.copyFileSync(path.join(FIX, 'lane-config.json'), path.join(XDG, 'cross-agent-review', 'config.json'));
export const BIN = makeFakeBin(SCRATCH);
process.env.PATH = `${BIN}:/usr/bin:/bin`;

export const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
export const plan = await import(path.join(SCRIPTS, 'plan.mjs'));
export const code = await import(path.join(SCRIPTS, 'code.mjs'));
const hooks = await import(path.join(SCRIPTS, 'hooks.mjs'));
export const local = await import(path.join(SCRIPTS, 'lib', 'local.mjs'));
export const recovery = await import(path.join(SCRIPTS, 'lib', 'recovery.mjs'));

before(() => { common.ensureHome(HOME); });
after(() => { fs.rmSync(SCRATCH, { recursive: true, force: true }); });

// ---------- helpers ----------

export function amendAll(repo) { gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '--amend', '--no-edit'); return gitc(repo, 'rev-parse', 'HEAD'); }
let repoCounter = 0;
export function makeRepo(name = `repo${++repoCounter}`, { enrolled = true } = {}) {
  const dir = path.join(SCRATCH, name);
  seedRepo(dir, { 'app.py': 'def avg(items):\n    total = sum(items)\n    return total / len(items)\n' });
  if (enrolled) common.changeRepositoryScope(dir, true, HOME);
  return fs.realpathSync(dir);
}
export const verdictDoc = (over = {}) => ({ review_rating: 8, verdicts: [
  { id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: 'app.py:3', change: 'guarded', fixed: true },
  { id: 'R1:F2', verdict: 'discard', reason: 'not required', evidence: 'CLAUDE.md:1' },
  { id: 'R1:D1', verdict: 'discard', reason: 'callers validate', evidence: 'app.py:2' },
], contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'pytest', result: 'passed' }], ...over });

export function addOrigin(repo, name) {
  const bare = path.join(SCRATCH, name);
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare);
  gitc(repo, 'remote', 'add', 'origin', bare);
  return bare;
}

/** Run `debate.mjs <command> ...args`; opts.cli selects another copy of the entrypoint. */
export function cli(command, args, opts = {}) {
  const r = spawnSync(process.execPath, [opts.cli || CLI, command, ...args], { encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) }, input: opts.input, cwd: opts.cwd || SCRATCH });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}
export function readFix(name) { return JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')); }
export function writeRelayResult(dir, { status = 'completed', doc, readOnlyViolation, extra = {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const finalMessage = doc ? `Here you go\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n` : '';
  const result = { schema: 'delegate-relay.result.v1', status, finalMessage, threadId: 'thread-1', startedAt: '2026-09-10T10:00:00.000Z', finishedAt: '2026-09-10T10:04:00.000Z', ...extra };
  if (readOnlyViolation !== undefined) result.readOnlyViolation = readOnlyViolation;
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50 } })}\n`);
  return dir;
}
export const PLAN_BODY = '# Plan\n\nStep 1: load files.\nStep 2: hash them.\n';
export const PLAN_REVISED = '# Plan\n\nStep 1: load files.\nStep 2: normalize CRLF, then hash them.\n';
export const SEAT = 'claude';
export const SESSION = 'sess-plan-1';
export function newPlanRun(overrides = {}) {
  const run = plan.newPlanRun({ seat: SEAT, sessionId: SESSION, cwd: SCRATCH, sourcePath: null, origin: 'stdin', timeout: '20m', ...overrides });
  common.createRun(HOME, run);
  return run.runId;
}
export const REVIEWER = { implementer: 'codex', lane: 'plan-main-claude', model: 'model-a', effort: 'high', source: 'global' };
export const SECOND_REVIEWER = { implementer: 'claude', lane: 'plan-debate', model: 'model-c', effort: 'high', source: 'global', role: 'secondary-1' };
export function attemptRelayDir(runId) {
  const run = common.loadRun(HOME, runId);
  const round = run.rounds[run.rounds.length - 1];
  const attempt = round.attempts[round.attempts.length - 1];
  return { relayDir: path.join(common.runDir(HOME, runId), attempt.dir, 'relay'), round: round.round, attempt: attempt.attempt };
}
export function runReviewRound(runId, body, doc, ingestOpts = {}) {
  plan.startRound(HOME, runId, body);
  plan.startAttempt(HOME, runId, REVIEWER);
  const { relayDir, round, attempt } = attemptRelayDir(runId);
  writeRelayResult(relayDir, { doc, ...ingestOpts });
  return plan.ingestPlanReview(HOME, runId, round, attempt, relayDir, { exitCode: 0 });
}
/** A round with both plan reviewers running; returns the folder where each relay leaves its result. */
export function startPairedAttempt() {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  const { relayDir } = attemptRelayDir(runId);
  return { runId, relayDir, secondaryDir: `${relayDir}-secondary-1` };
}
/** Fail the current round's attempt and its retry, so that only the user can continue the run. */
export function failBothAttempts(runId, extra = {}) {
  for (const retry of [false, true]) {
    plan.startAttempt(HOME, runId, REVIEWER, { retry });
    const { relayDir, round, attempt } = attemptRelayDir(runId);
    writeRelayResult(relayDir, { status: 'failed', extra });
    plan.ingestPlanReview(HOME, runId, round, attempt, relayDir);
  }
}
/** A plan run reviewed once and accepted unchanged, ready to finish. */
export function acceptedPlan(overrides) {
  const runId = newPlanRun(overrides);
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  return runId;
}
/** Wait until a detached plan review has ended, so its worker does not outlive the test. */
export function settledPlan(runId) { return cli('plan', ['wait', '--run', runId, '--max-wait', '60s']).json; }
/** A reviewer CLI that waits for its peer to start; FIRST_RELAY, HOLD_RELAY and FAIL_RELAY decide who finishes first, waits, or fails. */
export function installPairedCli(binDir, implementer, doc) {
  fs.mkdirSync(binDir, { recursive: true });
  const message = ['Here you go', '```json', JSON.stringify(doc, null, 2), '```', ''].join('\n');
  const isCodex = implementer === 'codex';
  const answer = isCodex
    ? `fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(message)});
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-paired' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } }));`
    : `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-paired', result: ${JSON.stringify(message)} }));`;
  fs.writeFileSync(path.join(binDir, implementer), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${isCodex ? 'codex-cli 0.99.0' : '2.1.0 (Claude Code)'}'); process.exit(0); }
if (args[0] === 'app-server') process.exit(2);
const out = path.dirname(args[args.indexOf('${isCodex ? '-o' : '--settings'}') + 1]);
const me = '${implementer}', peer = '${isCodex ? 'claude' : 'codex'}';
const marker = name => path.join(path.dirname(out), name);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(name) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(marker(name))) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + name);
    await sleep(20);
  }
}
(async () => {
  fs.writeFileSync(marker(me + '.started'), '');
  await waitFor(peer + '.started');
  if (me !== process.env.FIRST_RELAY) {
    await waitFor(peer + '.finished');
    if (process.env.HOLD_RELAY) await waitFor('release');
  }
  const failed = process.env.FAIL_RELAY === me;
  if (failed) process.stderr.write('Reviewer unavailable\\n');
  else {
    ${answer}
  }
  fs.appendFileSync(marker('finished-order'), me + '\\n');
  fs.writeFileSync(marker(me + '.finished'), '');
  process.exit(failed ? 1 : 0);
})();
`, { mode: 0o755 });
}
export function hookPayload(sessionId, cwd, extra = {}) { return { session_id: sessionId, cwd, transcript_path: path.join(SCRATCH, 'transcript.jsonl'), permission_mode: 'default', hook_event_name: 'Stop', ...extra }; }
export function hook(seat, event, payload, opts = {}) { return hooks.handleHook(seat, event, payload, { home: HOME, env: { ...process.env, ...(opts.env || {}) }, now: opts.now }); }

// ---------- code workflow with backend fixtures ----------

export function ingestFixture(runId, fixture, { exitCode = 0, mutate } = {}) {
  const run = common.loadRun(HOME, runId);
  const round = run.rounds[run.rounds.length - 1];
  const attempt = round.attempts[round.attempts.length - 1];
  const backendDir = path.join(common.runDir(HOME, runId), attempt.dir, 'backend');
  let doc = JSON.parse(JSON.stringify(readFix(fixture)));
  doc.base.sha = run.code.baseSha;
  doc.snapshotCommit = round.candidateCommit;
  if (mutate) doc = mutate(doc) || doc;
  fs.mkdirSync(backendDir, { recursive: true });
  fs.writeFileSync(path.join(backendDir, 'run.json'), JSON.stringify(doc));
  for (const stage of ['main', 'debate', 'final']) {
    if (!doc.stages[stage]) continue;
    const dir = path.join(backendDir, stage);
    fs.mkdirSync(dir, { recursive: true });
    const isMain = stage !== 'debate';
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(isMain ? { status: 'completed', threadId: `t-${stage}`, model: 'model-a', effort: 'medium', eventsPath: path.join(dir, 'events.jsonl') } : { status: 'completed', sessionId: 's-debate', cost: 0.5, readOnlyViolation: null }));
    if (isMain) fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 20 } })}\n`);
  }
  return code.ingestCodeReview(HOME, runId, round.round, attempt.attempt, backendDir, { exitCode, seconds: 12 });
}
export function startCodeRoundAndAttempt(runId, opts = {}) {
  const run = common.loadRun(HOME, runId);
  const pre = code.codePreflight(HOME, run, { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  if (!opts.retry) code.startCodeRound(HOME, runId, pre);
  code.startCodeAttempt(HOME, runId, { retry: opts.retry === true });
}
/** Record a verdict without findings through the CLI and return its answer. */
export function cleanVerdict(runId, round = 1) {
  const file = path.join(common.runDir(HOME, runId), `clean-verdict-${round}.json`);
  fs.writeFileSync(file, JSON.stringify({ review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
  const result = cli('code', ['verdict', '--run', runId, '--round', String(round), '--verdicts', file]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.json;
}
/** `code review` through the real CLI, with a fixture in place of the model backend. */
export function reviewWithFixture(runId, fixture) {
  return cli('code', ['review', '--run', runId], { cli: fakeBackendCli(), env: { TEST_RUN_FILE: path.join(common.runDir(HOME, runId), 'run.json'), TEST_BACKEND_FIXTURE: path.resolve(FIX, fixture) } });
}
let fakeCli = null;
/** A copy of the skill whose `review` command writes a fixture backend run instead of calling models. */
function fakeBackendCli() {
  if (fakeCli) return fakeCli;
  const copy = path.join(SCRATCH, 'fake-backend', 'debate');
  fs.cpSync(SKILL, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'scripts', 'review.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    export async function runReview(opts) {
      const run = JSON.parse(fs.readFileSync(process.env.TEST_RUN_FILE, 'utf8'));
      const doc = JSON.parse(fs.readFileSync(process.env.TEST_BACKEND_FIXTURE, 'utf8'));
      doc.base.sha = run.code.baseSha;
      doc.snapshotCommit = run.rounds.at(-1).candidateCommit;
      const out = opts.outDir;
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(doc));
      return { exitCode: 0, outDir: out, runLog: doc, stdout: '', stderr: '' };
    }
  `);
  fakeCli = path.join(copy, 'scripts', 'debate.mjs');
  return fakeCli;
}
