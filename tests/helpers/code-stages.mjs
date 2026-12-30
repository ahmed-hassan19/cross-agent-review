// Shared stub reviewers and repository fixture for code-stage and stage-reuse tests.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadRun } from '../../skills/cross-agent-review/scripts/lib/common.mjs';
import { makeFakeBin, writeCrossDebateConfig } from './fake-cli.mjs';
import { git, makeRepo, makeTmp } from './repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
const REVIEW = path.resolve('skills/cross-agent-review/scripts/review.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });

const SESSION = 'stages';
const HEAD = '0'.repeat(40);
export const NOTE = { id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'b can be zero', evidence: 'no guard', recommendation: 'guard b' };
export const BLOCKER = { ...NOTE, severity: 'blocking' };
export const PATCH = { suggestion: 'export const div = (a, b) => (b ? a / b : 0);' };
export const BOTH = ['main:lead', 'debate:rival'];
export const ALL = [...BOTH, 'final:judge'];

export const payloads = (finding, verdict = 'confirm') => ({
  main: { schema: 'debate-review.findings.v1', head: HEAD, verdict: 'needs-attention', summary: 'One finding.', findings: [finding] },
  debate: { schema: 'debate-review.debate.v1', head: HEAD, verdicts: [{ id: 'F1', verdict, reason: 'checked' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', head: HEAD, summary: 'One finding.', findings: [{ ...finding, suggestion: undefined, status: 'agreed' }] },
});
export const disputed = finding => payloads(finding, 'refute');
export const dispositions = doc => doc.findings.map(f => [f.id, f.status, f.severity]);

const stub = (name) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${name === 'codex' ? 'codex-cli 0.99.0' : '2.1.0 (Claude Code)'}'); process.exit(0); }
const model = args[args.indexOf('${name === 'codex' ? '-m' : '--model'}') + 1];
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(process.env.CALL_LOG, stage + ':' + model + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.limited || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests\\n'); process.exit(1); }
if ((rules.crash || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
const answer = '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`';
${name === 'codex' ? `fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));`
    : `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + stage, usage: { input_tokens: 7, output_tokens: 3 }, result: answer }));`}
`;

const CONFIG = { lead: { cli: 'codex', model: 'lead' }, challenger: { cli: 'claude', model: 'rival' }, judge: { cli: 'codex', model: 'judge' }, lanes: { spare: { cli: 'codex', model: 'spare' } } };
const BIN_ROOT = makeTmp('code-stages-bin-');
const SHARED_BIN = makeFakeBin(BIN_ROOT, { codex: stub('codex'), claude: stub('claude') });
after(() => fs.rmSync(BIN_ROOT, { recursive: true, force: true }));

/** A repository with a candidate that changes `file`, ready to be reviewed. */
export function setup(t, { file = 'app.js' } = {}) {
  const root = makeTmp('code-stages-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const repo = makeRepo(at('repo'), { 'app.js': 'export const div = (a, b) => a;\n' });
  const home = at('home');
  const env = { ...process.env, PATH: `${SHARED_BIN}:/usr/bin:/bin`, HOME: root, DEBATE_HOME: home, XDG_CONFIG_HOME: at('xdg'), DEBATE_CODEX_ISOLATE: '0', RULES_FILE: at('rules.json'), CALL_LOG: at('calls.txt') };
  const commit = (text, ...args) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', ...args);
  };
  const configure = extra => writeCrossDebateConfig(at('xdg'), { ...CONFIG, ...extra });
  const rules = doc => fs.writeFileSync(at('rules.json'), JSON.stringify(doc));
  const node = (args, extraEnv) => {
    fs.writeFileSync(at('calls.txt'), '');
    const res = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...env, ...extraEnv } });
    return { ...res, calls: fs.readFileSync(at('calls.txt'), 'utf8').split('\n').filter(Boolean) };
  };
  const cli = (args, extraEnv) => {
    const res = node([CLI, 'code', ...args], extraEnv);
    return { ...res, doc: res.status === 0 ? JSON.parse(res.stdout) : null };
  };
  const base = git(repo, 'rev-parse', 'HEAD');
  commit('export const div = (a, b) => a / b;\n', '-m', 'candidate');
  configure();
  const begun = cli(['begin', '--cwd', repo, '--seat', 'claude', '--session', SESSION, '--adopt', '--base', base, '--reason', 'local only']);
  assert.equal(begun.status, 0, begun.stderr);
  const { runId } = begun.doc;
  const fix = (isFixed = true) => {
    commit('fixed\n', '--amend', '--no-edit');
    fs.writeFileSync(at('verdicts.json'), JSON.stringify({ review_rating: 7, verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: `${file}:1`, change: 'fixed', fixed: isFixed }], contest_rulings: [], assumptions: [], missed: [] }));
    assert.equal(cli(['verdict', '--run', runId, '--round', '1', '--verdicts', at('verdicts.json')]).doc.next, 'continue');
  };
  const review = (args = [], extraEnv) => cli(args[0] === 'resume'
    ? ['resume', '--run', runId, '--seat', 'claude', '--session', SESSION, '--reason', 'user authorized: try again', ...args.slice(1)]
    : ['review', '--run', runId, ...args], extraEnv);
  const backend = (opts) => {
    const all = { local: true, repoDir: repo, base, finalLane: 'review-final', candidate: { judge: true, singleReviewer: null }, native: null, outDir: fs.mkdtempSync(at('backend-')), ...opts };
    const res = node(['--input-type=module', '-e', 'const { runReview } = await import(process.argv[1]); await runReview(JSON.parse(process.argv[2]), { quiet: true });', REVIEW, JSON.stringify(all)]);
    assert.equal(res.status, 0, res.stderr);
    return res.calls;
  };
  const standalone = (...args) => {
    const outDir = fs.mkdtempSync(at('standalone-'));
    const res = node([CLI, 'review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', outDir, ...args]);
    assert.equal(res.status, 0, res.stderr);
    return { calls: res.calls, stdout: res.stdout, hasFinalDir: fs.existsSync(path.join(outDir, 'final')), ...JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8')).stages };
  };
  // Each retry changes the same run. Restore its original paths, including the candidate's Git metadata.
  const snapshot = () => {
    const dir = at('snapshot');
    const names = ['home', 'xdg', 'repo'];
    for (const name of names) fs.cpSync(at(name), path.join(dir, name), { recursive: true });
    return () => {
      for (const name of names) {
        fs.rmSync(at(name), { recursive: true, force: true });
        fs.cpSync(path.join(dir, name), at(name), { recursive: true });
      }
    };
  };
  return { home, runId, configure, rules, commit, review, fix, backend, standalone, snapshot, run: () => loadRun(home, runId) };
}
