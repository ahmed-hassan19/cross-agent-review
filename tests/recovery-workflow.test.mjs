import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { git as gitc, commitAll } from './helpers/repo.mjs';
import {
  SCRIPTS, CLI, SCRATCH, HOME, XDG, common, plan,
  makeRepo, cli, readFix, PLAN_BODY, PLAN_REVISED, SEAT,
  newPlanRun, REVIEWER, runReviewRound, acceptedPlan, hookPayload, hook,
} from './helpers/workflow.mjs';

// ---------- locking and concurrency ----------

test('locks: concurrent ledger and stats updates are serialized; stale locks are reclaimed; release is ownership-aware', async () => {
  const repo = makeRepo();
  const identity = common.repoIdentity(repo);
  const script = `
    import { updateLedger, upsertStatsRow } from ${JSON.stringify(path.join(SCRIPTS, 'lib', 'common.mjs'))};
    import fs from 'node:fs';
    const identity = ${JSON.stringify(identity)};
    while (!fs.existsSync(${JSON.stringify(path.join(SCRATCH, 'lock-go'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    for (let i = 0; i < 5; i++) {
      updateLedger(${JSON.stringify(HOME)}, identity, (l) => { l.counter = (l.counter || 0) + 1; return l; });
      upsertStatsRow(${JSON.stringify(HOME)}, { schema: 'debate.stats.v1', recordType: 'run', runId: process.argv[2] + '-' + i, kind: 'plan', claims: {}, tokens: {}, perRound: [], ratings: { plan: [], review: [] }, startedAt: new Date().toISOString() });
    }
  `;
  const file = path.join(SCRATCH, 'lock-worker.mjs');
  fs.writeFileSync(file, script);
  // all workers start together behind a barrier file, so their updates overlap
  const workers = [];
  for (let i = 0; i < 6; i++) {
    const child = spawn(process.execPath, [file, `w${i}`], { env: process.env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    workers.push(new Promise((resolve) => child.on('close', (status) => resolve({ status, stderr }))));
  }
  fs.writeFileSync(path.join(SCRATCH, 'lock-go'), '');
  for (const w of await Promise.all(workers)) assert.equal(w.status, 0, w.stderr);
  assert.equal(common.loadLedger(HOME, identity.repoKey).counter, 30);
  assert.equal(common.readStats(HOME).filter(r => /^w\d-\d$/.test(r.runId)).length, 30);
  // the lock of a dead owner is reclaimed whatever its age, and the reclaimer leaves nothing behind
  const lockPath = path.join(SCRATCH, 'locks', 'stale.lock');
  fs.mkdirSync(path.dirname(lockPath));
  for (const at of [Date.now(), Date.now() - 120_000]) {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483000, token: 'dead', at }));
    assert.notEqual(common.withLock(lockPath, () => JSON.parse(fs.readFileSync(lockPath, 'utf8')).token), 'dead');
    assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), []);
  }
  for (const owner of [{ pid: process.pid, at: Date.now() - 120_000 }, { pid: process.pid }]) {
    fs.writeFileSync(lockPath, JSON.stringify(owner));
    assert.throws(() => common.withLock(lockPath, () => assert.fail('stole live lock'), { waitMs: 50 }), /lock busy/);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')), owner);
    fs.unlinkSync(lockPath);
  }
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 11 * 60_000 }));
  assert.equal(common.withLock(lockPath, () => 'recycled pid'), 'recycled pid');
  fs.writeFileSync(lockPath, JSON.stringify({ at: Date.now() - 120_000 }));
  assert.equal(common.withLock(lockPath, () => 'unknown stale owner'), 'unknown stale owner');
  fs.writeFileSync(lockPath, JSON.stringify({ at: Date.now() }));
  assert.throws(() => common.withLock(lockPath, () => {}, { waitMs: 50 }), /lock busy/);
  // a lock that is still empty is being written, unless it has been empty for long
  fs.writeFileSync(lockPath, '');
  assert.throws(() => common.withLock(lockPath, () => {}, { waitMs: 50 }), /lock busy/);
  fs.utimesSync(lockPath, new Date(), new Date(Date.now() - 120_000));
  assert.equal(common.withLock(lockPath, () => 'empty stale lock'), 'empty stale lock');
  // a live lock owned by another token is not released by a holder whose lock was stolen
  const stolen = path.join(SCRATCH, 'stolen.lock');
  common.withLock(stolen, () => { fs.writeFileSync(stolen, JSON.stringify({ pid: process.pid, token: 'someone-else', at: Date.now() })); });
  assert.equal(fs.existsSync(stolen), true);
  assert.equal(JSON.parse(fs.readFileSync(stolen, 'utf8')).token, 'someone-else');
  fs.unlinkSync(stolen);
  // a live lock held by this process makes a second acquisition wait and fail
  common.withLock(stolen, () => { assert.throws(() => common.withLock(stolen, () => {}, { waitMs: 150 }), /lock busy/); });
});

test('statistics: audit rows excluded from run averages, filters, null denominators', () => {
  const finished = acceptedPlan({ sessionId: 'sess-stats' });
  plan.finishPlan(HOME, finished);
  const planRow = common.statsRowFromRun(common.loadRun(HOME, finished));
  const codeRow = { ...planRow, runId: 'code-run', kind: 'code', rounds: 3, outcome: 'passed', agents: [{ lane: 'review-main', seconds: 5 }] };
  const audit = { recordType: 'audit', type: 'waiver', kind: 'plan', seat: SEAT };
  const rows = [planRow, codeRow, audit, { ...audit, kind: 'code', seat: 'codex' }];
  const all = common.computeStats(rows);
  assert.deepEqual([all.runs, all.audits, all.rounds.averagePerRun], [2, 2, 2]);
  const plans = common.computeStats(rows, { kind: 'plan' });
  assert.deepEqual([plans.runs, plans.audits, plans.outcomes], [1, 1, { completed: 1 }]);
  const claudeCode = common.computeStats(rows, { kind: 'code', seat: 'claude' });
  assert.deepEqual([claudeCode.runs, claudeCode.audits, claudeCode.outcomes, claudeCode.byLane['review-main'].agents], [1, 0, { passed: 1 }, 1]);
  assert.equal(common.computeStats([], {}).claims.precision, null);
  assert.equal(common.computeStats([], {}).reviewer.failureRate, null);
});

test('compact history and handoff retain actions while local artifacts retain complete review data', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  const run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  run.rounds[0].review.summary = 'DUPLICATE_SUMMARY_SENTINEL';
  run.rounds[0].review.reviews = [{ reviewer: 'IDENTITY_SENTINEL', summary: 'RAW_REPORT_SENTINEL' }];
  run.rounds[0].review.findings[0].reviewer = 'IDENTITY_SENTINEL';
  run.rounds[0].verdict.assumptions[0].resolution = 'open';
  const history = plan.renderHistory(run, 2);
  assert.doesNotMatch(history, /DUPLICATE_SUMMARY_SENTINEL|RAW_REPORT_SENTINEL|IDENTITY_SENTINEL|rating|usage|seconds|reviews/);
  const normalized = JSON.parse(history)[0];
  assert.equal(normalized.findings[0].claim, run.rounds[0].review.findings[0].claim);
  assert.equal(normalized.verdicts[0].change, 'Added CRLF normalization to step 2');
  assert.equal(normalized.resolutions[0].resolution, 'open');
  assert.equal(normalized.missed[0].change, 'Documented exit codes');
  const section = plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab', unratedChanges: true });
  assert.match(section, /Added CRLF normalization|Documented exit codes/);
  assert.match(section, /Open decisions: A1:/);
  assert.match(section, /finished text differs/);
  assert.doesNotMatch(section, /rating|tokens|seconds|stop reason|DUPLICATE_SUMMARY_SENTINEL|IDENTITY_SENTINEL/);
  // A later resolution closes an older assumption in the handoff.
  run.rounds.push({ review: null, verdict: { assumptions: [{ id: 'A1', resolution: 'settled_from_repo' }] }, attempts: [] });
  assert.match(plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab' }), /Open decisions: none/);
  const stored = common.loadRun(HOME, runId);
  assert.equal(stored.rounds[0].review.rating, 6);
  assert.equal(stored.rounds[0].attempts[0].usage.input, 1000);
  assert.equal(stored.rounds[0].verdict.review_rating, 8);
});

test('handoff retains accepted unapplied findings and fixed-only missed changes', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  const verdict = readFix('verdict-round1-nochange.json');
  verdict.verdicts[0].verdict = 'confirm';
  const run = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, verdict);
  run.rounds[0].verdict.missed.push({ claim: 'Applied independent fix', evidence: 'source:1', fixed: true });
  const history = JSON.parse(plan.renderHistory(run, 2));
  assert.equal(history[0].missed.at(-1).fixed, true);
  const section = plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab' });
  assert.match(section, /Unresolved F1:/);
  assert.match(section, /Applied independent fix.*fixed/);
  assert.doesNotMatch(section, /change: undefined/);
});

test('handoff suppresses overturned changes and does not call no-op text applied', () => {
  const run = { runId: '00000000-0000-0000-0000-000000000000', outcome: 'completed', rounds: [
    { attempts: [], review: { findings: [{ id: 'F1', claim: 'Validation is needed', recommendation: 'Keep validation' }, { id: 'F2', claim: 'Handle errors', recommendation: 'Add handling' }] }, verdict: { verdicts: [{ id: 'F1', verdict: 'modify', change: 'Remove validation' }, { id: 'F2', verdict: 'confirm', change: 'None' }] } },
    { attempts: [], verdict: { contest_rulings: [{ id: 'F1', ruling: 'reverse', reason: 'Restore validation to prevent data loss' }] } },
  ] };
  const section = plan.renderReviewSection(run, { shortSha: '0123456789ab' });
  assert.doesNotMatch(section, /Applied F1: Remove validation|Applied F2: None/);
  assert.match(section, /Reversed F1: Restore validation to prevent data loss/);
  run.rounds[0].verdict.verdicts[0] = { id: 'F1', verdict: 'discard' };
  run.rounds[1].verdict.contest_rulings[0].reason = 'Evidence confirms finding';
  const reversedDiscard = plan.renderReviewSection(run, { shortSha: '0123456789ab' });
  assert.match(reversedDiscard, /Evidence confirms finding.*Validation is needed; recommendation: Keep validation/);
  assert.match(section, /Unresolved F2: Handle errors/);
});

test('begin clears a ledger entry whose run was never saved instead of reporting the worktree busy forever', () => {
  const repo = makeRepo();
  const sid = 'sess-orphan';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const orphan = '00000000-0000-4000-8000-00000000abcd';
  common.updateLedger(HOME, common.repoIdentity(repo), (l) => { l.active = { runId: orphan, seat: 'claude', sessionId: 'gone', sessionKey: 'claude:gone', baseSha: gitc(repo, 'rev-parse', 'HEAD'), branch: 'main', phase: 'awaiting', candidateCommit: null, candidateTree: null, commitsInRange: null, adopted: false, createdAt: new Date().toISOString() }; return l; });
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.active.runId, begun.runId);
  assert.ok(ledger.audit.some(e => e.type === 'orphan_candidate_cleared' && e.runId === orphan));
});

test('authorized waiver abandons an unchanged base without a receipt, but refuses dirty or staged work', () => {
  const repo = makeRepo();
  const sid = 'sess-abandon';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  const ledger = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  const head = gitc(repo, 'rev-parse', 'HEAD');
  const waive = reason => cli('code', ['waive', '--run', runId, '--reason', reason]);
  const reason = 'user approved: abandon this unchanged candidate';
  assert.equal(waive('abandon').status, 2);
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'keep me');
  assert.match(waive(reason).json.error.message, /not clean/);
  fs.unlinkSync(path.join(repo, 'untracked.txt'));
  fs.appendFileSync(path.join(repo, 'app.py'), '# changed\n');
  assert.match(waive(reason).json.error.message, /not clean/);
  gitc(repo, 'add', 'app.py');
  assert.match(waive(reason).json.error.message, /not clean/);
  assert.equal(ledger().active.runId, runId);
  gitc(repo, 'restore', '--staged', '--worktree', 'app.py');
  const result = waive(reason);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.outcome, 'abandoned');
  assert.equal(result.json.candidateCommit, null);
  assert.equal(ledger().active, null);
  assert.deepEqual(ledger().receipts, []);
  assert.deepEqual(ledger().approvals, []);
  assert.equal(gitc(repo, 'rev-parse', 'HEAD'), head);
  assert.ok(ledger().audit.some(e => e.type === 'candidate_abandoned' && e.runId === runId));
  assert.equal(cli('code', ['approve-push', '--run', runId]).status, 2);
  assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'abandoned');
  assert.deepEqual(ledger().receipts, []);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(cli('code', ['begin', '--seat', 'codex', '--session', 'next-task', '--cwd', repo]).json.ok, true);
});

test('both plan passes honor seat overrides without changing other seats or masking invalid overrides', () => {
  const repo = makeRepo();
  const fleetFile = path.join(XDG, 'cross-agent-review', 'config.json');
  const original = fs.readFileSync(fleetFile, 'utf8');
  try {
    const fleet = JSON.parse(original);
    fleet.lanes['plan-main-codex'] = { cli: 'claude', model: 'claude-fable-5-1', effort: 'xhigh' };
    fleet.lanes['plan-debate-codex'] = { cli: 'codex', model: 'gpt-6-astra', effort: 'xhigh' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    assert.deepEqual(plan.planLanes('codex', repo), ['plan-main-codex', 'plan-debate-codex']);
    assert.deepEqual(plan.planLanes('claude', repo), ['plan-main-claude', 'plan-debate']);
    const selected = plan.planPreflight('codex', repo);
    assert.equal(selected.ok, true, selected.reason);
    assert.deepEqual(selected.reviewers.map(r => [r.lane, r.model, r.effort]), [
      ['plan-main-codex', 'claude-fable-5-1', 'xhigh'],
      ['plan-debate-codex', 'gpt-6-astra', 'xhigh'],
    ]);
    fleet.lanes['plan-debate-codex'] = { cli: 'opencode' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    const invalid = plan.planPreflight('codex', repo);
    assert.equal(invalid.ok, false);
    assert.match(invalid.reason, /opencode requires model/);
  } finally {
    fs.writeFileSync(fleetFile, original);
  }
});

test('closing a lost owner’s run lets a different session start a new review', () => {
  for (const committed of [false, true]) {
    const repo = makeRepo();
    const oldRun = cli('code', ['begin', '--seat', 'claude', '--session', 'lost-original', '--cwd', repo]).json.runId;
    if (committed) { fs.writeFileSync(path.join(repo, 'candidate.txt'), 'old candidate'); commitAll(repo, 'old candidate'); }
    const caller = { seat: 'codex', sessionId: 'recovery-native' };
    const gate = () => common.gitGateDecision({ command: 'git commit -m recovery', cwd: repo, home: HOME, caller });
    assert.equal(gate().decision, 'deny');
    assert.equal(cli('code', ['waive', '--run', oldRun, '--reason', 'user approved: close stranded run']).json.outcome, committed ? 'waived' : 'abandoned');
    const next = cli('code', ['begin', '--seat', caller.seat, '--session', caller.sessionId, '--cwd', repo]);
    assert.equal(next.json.ok, true, next.stdout);
    assert.notEqual(next.json.runId, oldRun);
    assert.equal(gate().decision, 'pass');
  }
});

test('lost-owner recovery cannot waive or finish a running review or skip its pending verdict', () => {
  for (const status of ['running', 'awaiting_verdict']) {
    const repo = makeRepo();
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', 'stranded', '--cwd', repo]).json.runId;
    fs.writeFileSync(path.join(repo, 'candidate.txt'), 'candidate'); commitAll(repo, 'candidate');
    common.updateRun(HOME, runId, r => { r.status = status; return r; });
    assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'user approved: recover']).status, 2);
    assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.runId, runId);
  }
});

test('concurrent waiters record a dead worker once and leave its retry alone', async () => {
  const id = newPlanRun();
  plan.startRound(HOME, id, PLAN_BODY);
  plan.startAttempt(HOME, id, REVIEWER);
  plan.setAttemptPid(HOME, id, 1, 1, 2147483000);
  const wait = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'plan', 'wait', '--run', id]);
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', status => status ? reject(new Error(stdout)) : resolve(stdout));
  });
  const docs = (await Promise.all([wait(), wait()])).map(text => JSON.parse(text));
  assert.deepEqual(docs[0], docs[1]);
  assert.equal(docs[0].retryAvailable, true);
  assert.equal(common.loadRun(HOME, id).rounds[0].attempts[0].failure, 'worker_died');
  plan.startAttempt(HOME, id, REVIEWER, { retry: true });
  plan.setAttemptPid(HOME, id, 1, 1, process.pid);
  assert.equal(common.loadRun(HOME, id).rounds[0].attempts[1].pid, null);
});
