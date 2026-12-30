import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git } from './helpers/repo.mjs';
import { writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import {
  SCRATCH, XDG, HOME, CODEX_LOG, common, NATIVE_ON,
  ok, refused, answer, waitDoc, makeRepo, commit, planReview,
  beginPlan, codeDocs, beginCode, answerAll, discardAll, areas,
} from './helpers/native.mjs';

test('every code review stage finishes through native submit, in a snapshot inside the project, also with a diff too large to inline', () => {
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, judge: { cli: 'claude', model: 'judge' } });
  const repo = makeRepo('code-flow');
  const runId = beginCode(repo);
  ok(['code', 'review', '--run', runId, '--native'], { env: { DEBATE_INLINE_INPUT_BYTES: '0' } });
  const { seen, doc: reviewed } = answerAll('code', runId, codeDocs, ({ task }) => {
    const [, brief] = task.match(/Read the whole brief at (\S+) and/);
    const [, dir] = task.match(/Review the directory (\S+): /);
    assert.ok(dir.startsWith(path.join(repo, '.git') + path.sep), dir);
    const named = [...new Set(fs.readFileSync(brief, 'utf8').match(/\.debate-review\/[\w.-]+\w/g) ?? [])];
    assert.ok(named.length, 'the brief points to input files');
    assert.ok(named.some(name => fs.existsSync(path.join(dir, name))), `none of ${named} is in ${dir}`);
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /value = 2/);
  });
  assert.deepEqual(seen.map(r => [r.role, r.provider]), [['main', 'claude'], ['debate', 'codex'], ['final', 'claude']]);
  assert.equal(reviewed.status, 'completed', JSON.stringify(reviewed));
  assert.deepEqual(reviewed.agents.map(a => a.transport), ['native', 'native', 'native']);
  assert.deepEqual(areas(repo), []);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  discardAll(runId, reviewed);
  const finished = ok(['code', 'finish', '--run', runId]);
  assert.deepEqual([finished.outcome, finished.transport], ['passed', 'native'], JSON.stringify(finished));
  const { receipts: [receipt] } = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.deepEqual([receipt.transport, receipt.nativeReviewers.length], ['native', 3]);
  const push = ['code', 'approve-push', '--run', runId, '--remote', 'origin', '--ref', 'refs/heads/main'];
  git(repo, 'remote', 'add', 'origin', repo);
  refused(push, /reason/);
  assert.equal(ok([...push, '--reason', 'user approved: push it']).transport, 'native', 'the push request says how it was reviewed');
});

test('a reviewer of code that edits the checkout, not just its snapshot, voids the review', () => {
  const repo = makeRepo('code-edits');
  const runId = beginCode(repo, 's-edits');
  ok(['code', 'review', '--run', runId, '--native']);
  const { nativeRequests: [main] } = waitDoc('code', runId);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 3;\n');
  answer(main, codeDocs.main);
  const doc = waitDoc('code', runId);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
  assert.equal(doc.failureDetails.failureClass, 'read_only_violation');
});

test('a reviewer that commits its edits or switches the branch voids the review, although Git reports no changed files', () => {
  const edit = dir => { fs.writeFileSync(path.join(dir, 'app.js'), 'export const value = 4;\n'); git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'fix: by the reviewer'); };
  const snapshot = request => request.task.match(/Review the directory (.+?): resolve/)[1];
  for (const [name, kind, act] of [
    ['plan-commit', 'plan', (request, repo) => edit(repo)],
    ['plan-switch', 'plan', (request, repo) => git(repo, 'switch', '-q', '-c', 'elsewhere')],
    ['snapshot-commit', 'code', request => edit(snapshot(request))],
  ]) {
    const repo = makeRepo(name);
    const runId = kind === 'plan' ? beginPlan(repo).runId : beginCode(repo, `s-${name}`);
    if (kind === 'code') ok(['code', 'review', '--run', runId, '--native']);
    const { nativeRequests } = waitDoc(kind, runId);
    act(nativeRequests[0], repo);
    assert.equal(git(kind === 'code' ? snapshot(nativeRequests[0]) : repo, 'status', '--porcelain', '-uno'), '');
    for (const request of nativeRequests) answer(request, kind === 'code' ? codeDocs.main : planReview());
    const doc = waitDoc(kind, runId);
    assert.equal(doc.failureDetails?.failureClass, 'read_only_violation', `${name}: ${JSON.stringify(doc)}`.slice(0, 600));
  }
});

test('a reviewer that edited files and is then reported as failed still voids the review, and no background one hides it', () => {
  const repo = makeRepo('failed-edits');
  const { runId } = beginPlan(repo);
  const { nativeRequests: [first, second] } = waitDoc('plan', runId);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 3;\n');
  ok(['native', 'submit', '--request', first.id, '--failed', 'it stopped without an answer']);
  answer(second, planReview());
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
  assert.equal(doc.failureDetails.failureClass, 'read_only_violation');
  assert.equal(fs.existsSync(CODEX_LOG) || fs.existsSync(path.join(SCRATCH, 'claude.log')), false, 'no background reviewer started');
});

test('a waived candidate and a later push of its commit still say that a native reviewer was used', () => {
  const repo = makeRepo('waived');
  git(repo, 'remote', 'add', 'origin', repo);
  const runId = beginCode(repo, 's-waived');
  ok(['code', 'review', '--run', runId, '--native']);
  const { doc } = answerAll('code', runId, codeDocs);
  discardAll(runId, doc);
  const waive = id => ok(['code', 'waive', '--run', id, '--reason', 'user approved: skip the rest']);
  assert.equal(waive(runId).transport, 'native');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts[0].transport, 'native');
  const first = git(repo, 'rev-parse', 'HEAD');
  const next = ok(['code', 'begin', '--seat', 'claude', '--session', 's-waived', '--cwd', repo]).runId;
  commit(repo, 'app.js', 'export const value = 4;\n');
  assert.equal(waive(next).transport, undefined, 'this commit had no review');
  const push = ok(['code', 'approve-push', '--run', next, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push it']);
  assert.deepEqual([push.transport, push.nativeCommits], ['native', [first]]);
});
