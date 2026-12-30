import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git } from './helpers/repo.mjs';
import { writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import {
  SCRATCH, XDG, HOME, CODEX_LOG, BIN, common, native, LANES,
  NATIVE_ON, run, ok, refused, answer, waitDoc, makeRepo,
  commit, planReview, planVerdict, startPlan, beginPlan, beginCode, areas,
} from './helpers/native.mjs';

test('a plan review finishes through native submit; the receipt says the agent carried the answers', () => {
  const repo = makeRepo('plan-flow');
  const { runId, file } = beginPlan(repo);
  const doc = waitDoc('plan', runId);
  assert.deepEqual(doc.nativeRequests.map(({ new: isNew, role, provider, model }) => [isNew, role, provider, model]).sort(), [[true, 'primary', 'codex', 'provider default'], [true, 'secondary-1', 'claude', 'opus']]);
  for (const { id, task } of doc.nativeRequests) {
    const brief = task.match(/Read the whole brief at (\S+) and/)[1];
    assert.ok(task.includes(id) && task.includes(`Review the directory ${repo}:`), task);
    assert.ok(brief.startsWith(path.join(repo, '.git') + path.sep), 'readable without leaving the project');
    assert.match(fs.readFileSync(brief, 'utf8'), /Change the value in app\.js to 2/);
  }
  assert.equal(git(repo, 'status', '--porcelain', '--ignored'), '');
  const again = waitDoc('plan', runId, '2s');
  assert.deepEqual(again.nativeRequests.map(r => r.new), [false, false], 'a second wait waits, and repeats them only as already handed out');
  for (const request of doc.nativeRequests) answer(request, planReview());
  const reviewed = waitDoc('plan', runId);
  assert.equal(reviewed.status, 'completed', JSON.stringify(reviewed));
  assert.ok(reviewed.warnings.some(w => /started by the agent, which carried the answer; not an isolated reviewer/.test(w)), JSON.stringify(reviewed.warnings));
  assert.deepEqual(areas(repo), []);
  const verdicts = path.join(SCRATCH, 'plan-flow-verdicts.json');
  fs.writeFileSync(verdicts, JSON.stringify(planVerdict(reviewed.findings.map(f => f.id))));
  ok(['plan', 'verdict', '--run', runId, '--round', '1', '--plan', file, '--verdicts', verdicts]);
  ok(['plan', 'finish', '--run', runId]);
  const { receipt } = common.loadRun(HOME, runId).plan;
  assert.equal(receipt.transport, 'native', JSON.stringify(receipt));
  assert.deepEqual(receipt.nativeReviewers.map(r => [r.stage, r.requestedProvider, r.requestedModel, r.provider, r.model]).sort(), [['primary', 'codex', null, 'codex', 'some-model'], ['secondary-1', 'claude', 'opus', 'claude', 'opus']]);
  assert.match(fs.readFileSync(file, 'utf8'), /those reviews were not isolated/);
  assert.equal(fs.existsSync(path.join(SCRATCH, 'claude.log')), false);
});

test('in a linked worktree the review files stay inside the worktree and out of its status', () => {
  const main = makeRepo('linked-main');
  const repo = path.join(SCRATCH, 'linked');
  git(main, 'worktree', 'add', '-q', '-b', 'topic', repo);
  const { runId } = beginPlan(repo);
  const { nativeRequests } = waitDoc('plan', runId);
  assert.ok(nativeRequests[0].task.match(/brief at (\S+) and/)[1].startsWith(repo + path.sep));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  for (const request of nativeRequests) answer(request, planReview());
  assert.equal(waitDoc('plan', runId).status, 'completed');
  assert.deepEqual(areas(repo), []);
});

test('only the config turns native mode on: --native is refused without it, and an active app is needed without --native', () => {
  const active = { T3CODE_THREAD_ID: 't' }, settings = { nativeReviewers: true }, codex = [{ implementer: 'codex' }];
  assert.equal(native.nativeReviewers({}, codex, { settings, env: {} }), null);
  assert.deepEqual(native.nativeReviewers({}, codex, { settings, env: active }), { all: true });
  assert.equal(native.nativeReviewers({}, codex, { settings: {}, env: active }), null);
  assert.deepEqual(native.nativeReviewers({}, [{ implementer: 'native' }], { settings: {}, env: {} }), { all: false });
  writeCrossDebateConfig(XDG, LANES);
  const repo = makeRepo('option-off');
  const runs = () => fs.readdirSync(path.join(HOME, 'runs')).length;
  const before = runs();
  refused(startPlan(repo).args, /nativeReviewers.*: true under options in .*config\.json; only the user turns it on/);
  assert.equal(runs(), before, 'nothing was created');
  const runId = beginCode(repo, 's-off');
  refused(['code', 'review', '--run', runId, '--native'], /only the user turns it on/);
  for (const [lane, pattern] of [[{ cli: 'native', model: 'm' }, /provider/], [{ cli: 'native', provider: 'cursor' }, /model/], [{ cli: 'codex', provider: 'x' }, /provider/]]) {
    writeCrossDebateConfig(XDG, { ...LANES, lead: lane });
    const preflight = ok(startPlan(repo, []).args);
    assert.equal(preflight.status, 'preflight_failed');
    assert.match(preflight.error, pattern);
  }
});

test('the plan judge is asked for natively too', () => {
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, lanes: { 'plan-judge': { cli: 'claude', model: 'opus' } } });
  const repo = makeRepo('judge');
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests) answer(request, planReview());
  assert.equal(waitDoc('plan', runId).status, 'completed');
  const disputes = path.join(SCRATCH, 'disputes.json');
  fs.writeFileSync(disputes, JSON.stringify({ round: 1, disputes: [{ id: 'D1', findingIds: ['F1'], question: 'Is a test needed?', positions: [{ position: 'Yes', reason: 'Behaviour', evidence: 'app.js:1' }, { position: 'No', reason: 'Constant', evidence: 'app.js:1' }] }] }));
  ok(['plan', 'judge', '--run', runId, '--disputes', disputes]);
  const [request] = waitDoc('plan', runId).nativeRequests;
  assert.equal(request.role, 'judge');
  answer(request, { schema: 'debate-plan.judge.v1', round: 1, recommendations: [{ id: 'D1', recommendation: 'inconclusive', rationale: 'Too small to matter', evidence: 'app.js:1' }] });
  const doc = waitDoc('plan', runId);
  assert.equal(doc.judge.status, 'completed', JSON.stringify(doc.judge));
  assert.ok(doc.warnings.some(w => /judge: started by the agent/.test(w)), JSON.stringify(doc.warnings));
});

test('a GitHub pull request review skips native lanes, uses the background fallback, and stops before any reviewer when none is left', () => {
  const origin = makeRepo('pr-origin');
  const base = git(origin, 'rev-parse', 'HEAD');
  const head = commit(origin, 'app.js', 'export const value = 2;\n');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(SCRATCH, 'clone', '-q', origin, path.join(process.env.HOME, '.cache', 'debate-review', 'clones', 'github__github.com__up__r'));
  const pr = JSON.stringify({ title: 'feat: value', body: '', url: 'https://github.com/up/r/pull/7', headRefOid: head, headRefName: 'topic', baseRefName: 'main' });
  const gh = path.join(BIN, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$*" in *"pr view"*) echo '${pr}';; *.base.sha*) echo ${base};; esac\n`, { mode: 0o755 });
  const FAKE_CODEX = path.join(SCRATCH, 'pr-answer.md');
  const review = (config) => {
    writeCrossDebateConfig(XDG, { ...config, options: { nativeReviewers: true } });
    return run(['review', 'https://github.com/up/r/pull/7', '--dry-run', '--out-dir', path.join(SCRATCH, 'pr-out')], { env: { FAKE_CODEX, T3CODE_THREAD_ID: 't' } });
  };
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  fs.writeFileSync(FAKE_CODEX, 'not a review');
  const none = review({ lead, challenger: { cli: 'codex' } });
  assert.notEqual(none.status, 0);
  assert.match(none.stdout + none.stderr, /main: this review needs an isolated background reviewer.*No reviewer ran/);
  assert.equal(fs.existsSync(CODEX_LOG), false);
  const fallback = review({ lead: { ...lead, fallbacks: [{ cli: 'codex' }] }, challenger: { cli: 'codex' } });
  assert.match(fallback.stdout + fallback.stderr, /main: skipped the native reviewer of lane review-main/);
  assert.equal(fs.readFileSync(CODEX_LOG, 'utf8').split('\n')[0], 'ran', 'the main stage reached the fallback');
  assert.deepEqual(native.pendingRequests(HOME), []);
  fs.rmSync(gh);
});
