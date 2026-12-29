// Native mode: the agent starts the reviewers and hands their answers back with `native submit`. Offline and hermetic.
import { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeFakeBin, writeCrossDebateConfig } from './fake-cli.mjs';
import { commitAll, makeRepo as createRepo, makeTmp } from './repo.mjs';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'cross-agent-review', 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
export const SCRATCH = makeTmp('debate-native-');
export const XDG = path.join(SCRATCH, 'xdg');
export const HOME = path.join(SCRATCH, 'debate-home');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: path.join(SCRATCH, 'user'), DEBATE_HOME: HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DEBATE_CODEX_ISOLATE: '0' });
fs.mkdirSync(process.env.HOME, { recursive: true });
// The background codex answers from $FAKE_CODEX and logs that it ran; claude must never start.
export const CODEX_LOG = path.join(SCRATCH, 'codex.log');
export const BIN = makeFakeBin(SCRATCH, {
  claude: `#!/bin/sh\necho ran >> "${SCRATCH}/claude.log"\nexit 99\n`,
  codex: `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('codex-cli 0.99.0'); process.exit(0); }
fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(CODEX_LOG)}, 'ran\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], fs.readFileSync(process.env.FAKE_CODEX, 'utf8'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`,
});
process.env.PATH = `${BIN}:/usr/bin:/bin`;

export const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
export const native = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'native.mjs'));
export const { handleHook } = await import(path.join(SCRIPTS, 'hooks.mjs'));
common.ensureHome(HOME);
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

export const LANES = { lead: { cli: 'claude', model: 'opus' }, challenger: { cli: 'codex' } };
export const NATIVE_ON = { ...LANES, options: { nativeReviewers: true } };
beforeEach(() => { writeCrossDebateConfig(XDG, NATIVE_ON); fs.rmSync(CODEX_LOG, { force: true }); });

export const run = (args, { input = '', env = {} } = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: SCRATCH, input, encoding: 'utf8', env: { ...process.env, ...env } });
export const ok = (args, options) => { const r = run(args, options); assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}${r.stderr}`); return JSON.parse(r.stdout); };
export const refused = (args, pattern, options) => { const r = run(args, options); assert.notEqual(r.status, 0, r.stdout); assert.match(r.stdout + r.stderr, pattern); };
export const fence = doc => `Here is my review.\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
export const submit = (request, { provider = request.provider, model = request.model === 'provider default' ? 'some-model' : request.model, extra = [] } = {}) =>
  ['native', 'submit', '--request', request.id, '--provider', provider, '--model', model, '--answer', '-', ...extra];
export const answer = (request, doc, options = {}) => ok(submit(request, options), { input: typeof doc === 'string' ? doc : fence(doc) });
export const waitDoc = (kind, id, max = '20s') => {
  const r = run([kind, 'wait', '--run', id, '--max-wait', max, '--compact']);
  assert.ok(r.stdout, r.stderr);
  return JSON.parse(r.stdout);
};

export const makeRepo = name => createRepo(path.join(SCRATCH, name), { 'app.js': 'export const value = 1;\n' });
export function commit(dir, file, text) { fs.writeFileSync(path.join(dir, file), text); return commitAll(dir, `feat: ${file}`); }

const PLAN = '# Plan\n\nChange the value in app.js to 2.\n';
export const planReview = (round = 1) => ({
  schema: 'debate-plan.review.v1', round, plan_rating: 8, summary: 'Fine',
  findings: [{ id: 'F1', severity: 'non-blocking', axis: 'verification', confidence: 0.8, where: 'plan', claim: 'No test', evidence: 'app.js:1', recommendation: 'Add one' }],
  assumptions: [], contests: [],
});
export const planVerdict = ids => ({ review_rating: 8, verdicts: ids.map(id => ({ id, verdict: 'discard', reason: 'Trivial change', evidence: 'app.js:1' })), contest_rulings: [], assumptions: [], missed: [] });
export function startPlan(repo, extra = ['--native'], options = {}) {
  const file = path.join(SCRATCH, `${path.basename(repo)}-plan.md`);
  fs.writeFileSync(file, PLAN);
  return { file, args: ['plan', 'review', '--seat', 'opencode', '--session', `s-${path.basename(repo)}`, '--cwd', repo, '--new', '--plan', file, ...extra], options };
}
export const beginPlan = (repo, extra, options) => { const { file, args } = startPlan(repo, extra, options); return { file, ...ok(args, options) }; };

const FINDING = { file: 'app.js', line_start: 1, line_end: 1, severity: 'non-blocking', claim: 'The value has no test' };
export const codeDocs = {
  main: { schema: 'debate-review.findings.v1', verdict: 'approve', summary: 'ok', findings: [{ id: 'F1', axis: 'tests', confidence: 0.9, evidence: 'app.js:1', ...FINDING }] },
  debate: { schema: 'debate-review.debate.v1', verdicts: [{ id: 'F1', verdict: 'refute', evidence: 'app.js:1', reasoning: 'Covered' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', verdict: 'approve', summary: 'ok', findings: [{ id: 'F1', status: 'contested', ...FINDING }] },
};
export function beginCode(repo, session = 's-code') {
  const { runId } = ok(['code', 'begin', '--seat', 'claude', '--session', session, '--cwd', repo]);
  commit(repo, 'app.js', 'export const value = 2;\n');
  return runId;
}
/** Answers requests until the round is reviewed; returns every request seen. */
export function answerAll(kind, id, docs, onRequest = () => {}) {
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const doc = waitDoc(kind, id);
    if (!doc.nativeRequests) return { seen, doc };
    for (const request of doc.nativeRequests.filter(r => r.new)) { seen.push(request); onRequest(request); answer(request, docs[request.role] ?? docs); }
  }
  assert.fail('the review never finished');
}
/** Discard every finding of the reviewed round, as an orchestrator that disagrees would. */
export function discardAll(runId, { findings }) {
  const file = path.join(SCRATCH, `${runId}-verdicts.json`);
  fs.writeFileSync(file, JSON.stringify({ review_rating: 8, verdicts: findings.map(({ id }) => ({ id, verdict: 'discard', reason: 'Trivial', evidence: 'app.js:1' })), contest_rulings: [], assumptions: [], missed: [] }));
  ok(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', file]);
}
export const areas = repo => [...fs.readdirSync(repo), ...(fs.statSync(path.join(repo, '.git')).isDirectory() ? fs.readdirSync(path.join(repo, '.git')) : [])].filter(name => name.startsWith('.debate-native-'));
