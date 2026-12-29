import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git as gitc, commitAll } from './helpers/repo.mjs';
import {
  FIX, SCRATCH, HOME, BIN, common, code,
  amendAll, makeRepo, verdictDoc, addOrigin, cli, writeRelayResult, hookPayload, hook,
  ingestFixture, startCodeRoundAndAttempt, cleanVerdict, reviewWithFixture,
} from './helpers/workflow.mjs';

/** Remember a reviewed candidate; the returned function restores its run and its worktree, for the next case of a table. */
function rewindable(repo, runId) {
  const saved = common.loadRun(HOME, runId), head = gitc(repo, 'rev-parse', 'HEAD');
  return () => { gitc(repo, 'reset', '-q', '--hard', head); common.updateRun(HOME, runId, () => structuredClone(saved)); };
}
const CODE_SID = 'sess-code-1';

test('completed relay with no parsed debate stage is a diagnosed bad-output failure, not successful coverage', () => {
  const repo = makeRepo();
  const runId = cli('code', ['begin', '--seat', 'codex', '--session', 'parse-failure', '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  startCodeRoundAndAttempt(runId);
  const run = common.loadRun(HOME, runId);
  const attempt = run.rounds[0].attempts[0];
  const dir = path.join(common.runDir(HOME, runId), attempt.dir, 'backend');
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ stages: { main: { doc: { findings: [] } } } }));
  writeRelayResult(path.join(dir, 'main'), { status: 'completed' });
  writeRelayResult(path.join(dir, 'debate'), { status: 'completed', extra: { finalMessage: 'Let me inspect that in a scratch directory.' } });
  const failed = code.ingestCodeReview(HOME, runId, 1, 1, dir, { exitCode: 1, stderrTail: 'external_directory permission denied; implementer returned no parseable JSON block' });
  assert.equal(failed.rounds[0].review, null);
  assert.equal(failed.rounds[0].attempts[0].failure, 'bad_output');
  const details = code.codeDoc(failed).failureDetails;
  assert.equal(details.stage, 'debate');
  assert.equal(details.failureClass, 'bad_output');
  assert.match(details.finalMessage, /scratch directory/);
  assert.match(details.stderrTail, /permission denied/);
});

test('code recovery reports the failed stage, refuses changed candidates, and resumes without clearing history or minting a pass', () => {
  const repo = makeRepo();
  const sid = 'code-recovery';
  const runId = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  startCodeRoundAndAttempt(runId);
  const failBackend = () => {
    const r = common.loadRun(HOME, runId);
    const rd = r.rounds.at(-1), at = rd.attempts.at(-1);
    const dir = path.join(common.runDir(HOME, runId), at.dir, 'backend');
    writeRelayResult(path.join(dir, 'debate'), { status: 'failed', extra: { finalMessage: 'Service overloaded; try later', error: 'service busy' } });
    return code.ingestCodeReview(HOME, runId, rd.round, at.attempt, dir, { exitCode: 0 });
  };
  let run = failBackend();
  assert.equal(code.codeDoc(run).failureDetails.stage, 'debate');
  assert.equal(code.codeDoc(run).failureDetails.failureClass, 'service_error');
  assert.equal(run.rounds[0].review, null);
  code.startCodeAttempt(HOME, runId, { retry: true });
  common.updateRun(HOME, runId, r => { r.rounds[0].attempts.at(-1).pid = 2147483000; return r; });
  assert.equal(cli('code', ['wait', '--run', runId, '--max-wait', '1s']).json.status, 'failed');
  run = common.loadRun(HOME, runId);
  assert.equal(run.rounds[0].attempts.at(-1).failure, 'worker_died');
  assert.equal(code.codeDoc(run).needsUserDecision, true);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  const auth = { seat: 'codex', session: sid, reason: 'user authorized: try the original reviewer again' };
  fs.writeFileSync(path.join(repo, 'junk'), 'dirty\n');
  assert.throws(() => code.startCodeAttempt(HOME, runId, { resume: auth }), /dirty/);
  fs.unlinkSync(path.join(repo, 'junk'));
  const report = path.join(SCRATCH, 'code-recovery-self.md');
  fs.writeFileSync(report, 'Checked exact candidate; no independent review was available.');
  const self = cli('code', ['finish', '--run', runId, '--self-review', report, '--reason', 'user authorized: inspect it yourself']).json;
  assert.equal(self.outcome, 'failed');
  assert.equal(self.candidateClosed, false);
  code.startCodeAttempt(HOME, runId, { resume: auth });
  run = ingestFixture(runId, 'backend-clean.json');
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.selfReview, undefined);
  assert.equal(run.rounds.length, 1);
  assert.equal(run.rounds[0].attempts.length, 3);
  assert.equal(run.retryUsed, true);
  assert.equal(run.recoveries.length, 2);
});

test('code workflow: begin, commit, review with findings (withdrawn retained), fix + amend, second round clean (omitted final), finish passed, next task begins', () => {
  const repo = makeRepo();
  hook('claude', 'SessionStart', hookPayload(CODE_SID, repo));
  hook('claude', 'UserPromptSubmit', hookPayload(CODE_SID, repo, { prompt: 'implement' }));
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', CODE_SID, '--cwd', repo]).json;
  assert.equal(begun.ok, true);
  const runId = begun.runId;
  // review before any commit is a preflight rejection that consumes nothing
  let pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  assert.equal(pre.status, 'unsupported_state');
  assert.match(pre.reason, /no candidate commit/);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    total = sum(items)\n    return total / len(items)\n\ndef neg(x):\n    return -x\n');
  const c1 = commitAll(repo, 'feat: neg');
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'dirty');
  pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  assert.match(pre.reason, /not clean/);
  fs.unlinkSync(path.join(repo, 'scratch.txt'));
  startCodeRoundAndAttempt(runId);
  let run = ingestFixture(runId, 'backend-findings.json');
  assert.equal(run.status, 'awaiting_verdict', JSON.stringify(run.rounds[0].attempts[0]));
  assert.deepEqual(run.rounds[0].review.findings.map(f => [f.id, f.status, f.lane]), [['R1:F1', 'agreed', 'review-main'], ['R1:F2', 'withdrawn', 'review-main'], ['R1:D1', 'withdrawn', 'review-debate']]);
  assert.equal(run.rounds[0].attempts[0].agents.length, 3);
  assert.equal(run.rounds[0].attempts[0].agents[1].coverage, 'incomplete');
  assert.equal(run.rounds[0].attempts[0].agents[0].usage.input, 500);
  assert.equal(run.rounds[0].attempts[0].agents[0].coverage, 'sandbox');
  assert.equal(run.rounds[0].attempts[0].warnings.some(w => /unreported/.test(w)), false);
  for (const declaration of [{ fixed: true }, { change: 'guarded' }]) {
    const fake = { review_rating: 8, verdicts: run.rounds[0].review.findings.map(f => ({ id: f.id, verdict: f.id === 'R1:F1' ? 'confirm' : 'discard', reason: 'checked', evidence: 'app.py:3', ...(f.id === 'R1:F1' ? declaration : {}) })), contest_rulings: [], assumptions: [], missed: [], checks: [] };
    assert.throws(() => code.applyCodeVerdict(HOME, runId, 1, fake), /candidate tree is unchanged/);
    assert.equal(common.loadRun(HOME, runId).status, 'awaiting_verdict');
  }
  // verdict must cover withdrawn findings too
  const verdictFile = path.join(common.runDir(HOME, runId), 'verdict-1.json');
  fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 8, verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: 'app.py:3', fixed: true }], contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'pytest', result: 'passed' }] }));
  assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdictFile]).status, 2);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    total = sum(items)\n    return total / len(items) if items else 0\n\ndef neg(x):\n    return -x\n');
  const c2 = amendAll(repo);
  assert.notEqual(c1, c2);
  fs.writeFileSync(verdictFile, JSON.stringify(verdictDoc()));
  let v = cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdictFile]).json;
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.next, 'continue');
  assert.equal(v.changed, true);
  assert.deepEqual(v.unfixedBlockers, []);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'whatever']).status, 2);
  // finishing now would be changed_after_review, not passed
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  startCodeRoundAndAttempt(runId);
  run = ingestFixture(runId, 'backend-clean.json');
  assert.equal(run.status, 'awaiting_verdict');
  assert.deepEqual(run.rounds[1].review.findings, []);
  v = cleanVerdict(runId, 2);
  assert.equal(v.next, 'stop');
  assert.equal(v.stopReason, 'no_changes');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output.decision, 'block');
  const fin = cli('code', ['finish', '--run', runId]).json;
  assert.equal(fin.outcome, 'passed', JSON.stringify(fin));
  assert.equal(fin.candidateCommit, c2);
  assert.equal(fin.checks.length, 1);
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.active, null);
  assert.equal(ledger.receipts.at(-1).outcome, 'passed');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output, null);
  // repeated finish is idempotent; stats row exists once with 2 rounds
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  const rows = common.readStats(HOME).filter(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rounds, 2);
  assert.equal(rows[0].outcome, 'passed');
  assert.equal(rows[0].tokens.complete, false);
  // a second fresh task in the same session starts at the new HEAD
  const begun2 = cli('code', ['begin', '--seat', 'claude', '--session', CODE_SID, '--cwd', repo]).json;
  assert.equal(begun2.ok, true, JSON.stringify(begun2));
  assert.equal(begun2.baseSha, c2);
  fs.writeFileSync(path.join(repo, 'two.txt'), '2');
  commitAll(repo, 'feat: two');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output.decision, 'block');
  assert.equal(cli('code', ['waive', '--run', begun2.runId, '--reason', 'whatever']).status, 2);
  const waived = cli('code', ['waive', '--run', begun2.runId, '--reason', 'comment-only change, user approved']).json;
  assert.equal(waived.outcome, 'waived');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output, null);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'waiver' && r.runId === begun2.runId));
});

test('blocked finish keeps ownership and receipts, requires an amended tree to re-review, and permits passing or waiving', () => {
  const repo = makeRepo();
  const sid = 'sess-blocked-finish';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  const verdict = (id, round, findings) => {
    const file = path.join(common.runDir(HOME, id), `verdict-${round}.json`);
    fs.writeFileSync(file, JSON.stringify({ review_rating: 8, verdicts: findings.map(f => ({ id: f.id, verdict: f.id.endsWith(':F1') ? 'confirm' : 'discard', reason: 'checked', evidence: 'app.py:3', fixed: false })), contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    const result = cli('code', ['verdict', '--run', id, '--round', String(round), '--verdicts', file]);
    assert.equal(result.status, 0, result.stderr);
    return result.json;
  };
  const reviewed = reviewWithFixture(runId, 'backend-findings.json');
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.equal(reviewed.json.runStatus, 'awaiting_verdict');
  assert.equal(verdict(runId, 1, reviewed.json.findings).stopReason, 'no_changes');
  const blocked = cli('code', ['finish', '--run', runId]).json;
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.candidateClosed, false);
  assert.deepEqual(blocked.unresolvedFindings, ['R1:F1']);
  const ledger = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(common.loadRun(HOME, runId).status, 'continue');
  assert.equal(ledger().active.runId, runId);
  const stats = () => common.readStats(HOME).filter(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(stats().length, 1);
  assert.equal(stats()[0].outcome, 'blocked');
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.equal(stats().length, 1);
  assert.deepEqual(ledger().receipts.map(r => r.outcome), ['blocked']);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  assert.ok(hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'fix it' })).output.hookSpecificOutput.additionalContext.includes(runId));
  const runsBefore = fs.readdirSync(path.join(HOME, 'runs')).sort();
  const busy = cli('code', ['begin', '--adopt', '--seat', 'codex', '--session', 'other-blocked-seat', '--cwd', repo, '--reason', 'observed local creation without push']).json;
  assert.equal(busy.status, 'candidate_busy');
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'runs')).sort(), runsBefore, 'a refused begin leaves no run behind');
  assert.equal(busy.runId, runId);
  assert.deepEqual(busy.owner, { seat: 'claude', sessionId: sid });
  const unchanged = reviewWithFixture(runId, 'backend-findings.json');
  assert.equal(unchanged.status, 2);
  assert.match(unchanged.json.error.message, /unchanged candidate tree; amend/);
  assert.equal(common.loadRun(HOME, runId).rounds.length, 1);
  assert.equal(cli('code', ['approve-push', '--run', runId]).status, 2);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  const amended = amendAll(repo);
  assert.equal(gitc(repo, 'rev-parse', 'HEAD^'), blocked.baseSha);
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  const cleanFixture = path.join(SCRATCH, 'backend-clean-fixed-r1f1.json');
  const cleanDoc = JSON.parse(fs.readFileSync(path.join(FIX, 'backend-clean.json'), 'utf8'));
  const resolved = [{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 guards empty list' }];
  cleanDoc.stages.main.doc.prior_blockers = resolved;
  cleanDoc.stages.debate.doc.prior_blockers = resolved;
  cleanDoc.stages.final = { shortCircuited: true, seconds: 0, doc: { schema: 'debate-review.final.v1', head: 'HEAD', summary: 'Looks fine.', findings: [], prior_blockers: resolved } };
  fs.writeFileSync(cleanFixture, JSON.stringify(cleanDoc));
  const clean = reviewWithFixture(runId, cleanFixture);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.json.round, 2);
  assert.equal(clean.json.runStatus, 'awaiting_verdict');
  assert.equal(clean.json.outcome, null);
  assert.equal(common.loadRun(HOME, runId).finishedAt, null);
  verdict(runId, 2, clean.json.findings);
  const activeBefore = ledger().active;
  const passed = cli('code', ['finish', '--run', runId]).json;
  assert.equal(passed.outcome, 'passed');
  assert.equal(passed.candidateCommit, amended);
  assert.equal(passed.candidateClosed, true);
  assert.equal(ledger().active, null);
  assert.deepEqual(ledger().receipts.map(r => [r.runId, r.outcome]), [[runId, 'blocked'], [runId, 'passed']]);
  // A finish interrupted after saving the run but before the ledger is repaired by repeating finish, once.
  common.updateLedger(HOME, common.repoIdentity(repo), (l) => { l.active = activeBefore; l.receipts.pop(); return l; });
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.equal(ledger().active, null);
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.deepEqual(ledger().receipts.map(r => [r.runId, r.outcome]), [[runId, 'blocked'], [runId, 'passed']]);
  assert.equal(stats().length, 1);
  assert.equal(stats()[0].outcome, 'passed');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output, null);
  assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'user approved: test waiver']).status, 2);
  const next = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(next.ok, true);
  fs.writeFileSync(path.join(repo, 'change.txt'), 'next candidate\n');
  commitAll(repo, 'feat: next');
  const nextReview = reviewWithFixture(next.runId, 'backend-findings.json').json;
  verdict(next.runId, 1, nextReview.findings);
  assert.equal(cli('code', ['finish', '--run', next.runId]).json.outcome, 'blocked');
  assert.equal(common.loadRun(HOME, next.runId).status, 'continue');
  const waived = cli('code', ['waive', '--run', next.runId, '--reason', 'user approved: waive blocker']).json;
  assert.equal(waived.outcome, 'waived');
  assert.equal(waived.waivedFrom, 'blocked');
  assert.equal(ledger().active, null);
  assert.equal(cli('code', ['waive', '--run', next.runId, '--reason', 'user approved: repeat']).status, 2);
});

test('agreed stop, code: a non-blocking finding fixed by amendment with no_further_review stops and finishes passed with the amendment disclosed; blockers and unfixed withdrawn blockers continue', () => {
  const repo = makeRepo();
  const sid = 'sess-agreed-code';
  addOrigin(repo, 'bare-agreed.git');
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const softenF1 = (d) => { for (const f of [...d.stages.main.doc.findings, ...d.stages.final.doc.findings]) if (f.id === 'F1') f.severity = 'non-blocking'; return d; };
  const cycle = (label, mutate, over, { mixed = false, amendText = `# fix ${label}\n`, extraFile = null } = {}) => {
    const b = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
    assert.equal(b.ok, true, JSON.stringify(b));
    fs.appendFileSync(path.join(repo, 'app.py'), `# ${label}\n`);
    commitAll(repo, `feat: ${label}`);
    startCodeRoundAndAttempt(b.runId);
    ingestFixture(b.runId, 'backend-findings.json', { mutate });
    if (extraFile) {
      fs.mkdirSync(path.dirname(path.join(repo, extraFile)), { recursive: true });
      fs.writeFileSync(path.join(repo, extraFile), amendText);
    } else {
      fs.appendFileSync(path.join(repo, 'app.py'), amendText);
    }
    if (mixed) fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '- Updated averages.\n');
    const amended = amendAll(repo);
    const file = path.join(common.runDir(HOME, b.runId), 'v.json');
    fs.writeFileSync(file, JSON.stringify(verdictDoc({ no_further_review: true, ...over })));
    const v = cli('code', ['verdict', '--run', b.runId, '--round', '1', '--verdicts', file]).json;
    assert.equal(v.ok, true, JSON.stringify(v));
    return { runId: b.runId, amended, v };
  };
  const agreed = cycle('agreed', softenF1, {});
  assert.deepEqual(common.loadRun(HOME, agreed.runId).rounds[0].review.findings.map(f => [f.id, f.severity, f.status]), [['R1:F1', 'non-blocking', 'agreed'], ['R1:F2', 'non-blocking', 'withdrawn'], ['R1:D1', 'blocking', 'withdrawn']]);
  assert.equal(agreed.v.next, 'stop');
  assert.equal(agreed.v.stopReason, 'agreed');
  assert.equal(agreed.v.agreed, true);
  assert.equal(agreed.v.changedAfterReview, true);
  assert.equal(code.computeOutcome(common.loadRun(HOME, agreed.runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'passed');
  // a further amendment after the agreed stop is unreviewed again
  fs.appendFileSync(path.join(repo, 'app.py'), '# late\n');
  amendAll(repo);
  assert.equal(code.computeOutcome(common.loadRun(HOME, agreed.runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  gitc(repo, 'reset', '-q', '--hard', agreed.amended);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  const fin = cli('code', ['finish', '--run', agreed.runId]).json;
  assert.equal(fin.outcome, 'passed', JSON.stringify(fin));
  assert.equal(fin.unreviewedAmendment, true);
  assert.equal(fin.candidateCommit, agreed.amended);
  assert.match(fin.warnings.join(' '), /agreed stop: finished tree .* amends the reviewed tree/);
  const receipt = common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts.at(-1);
  assert.equal(receipt.commitSha, agreed.amended);
  assert.equal(receipt.unreviewedAmendment, true);
  assert.equal(receipt.reviewedCommit, common.loadRun(HOME, agreed.runId).code.reviewedCommit);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output, null);
  assert.equal(cli('code', ['finish', '--run', agreed.runId]).json.unreviewedAmendment, true);
  const approved = cli('code', ['approve-push', '--run', agreed.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push the agreed candidate to origin main']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.unreviewedAmendment, true);
  assert.ok(approved.command.startsWith(`cd '${repo}' && git push`));
  // negatives: a live blocking finding, even when fixed, and a withdrawn blocker confirmed but left unfixed
  const blocker = cycle('blocker', null, {});
  assert.equal(blocker.v.next, 'continue');
  assert.equal(blocker.v.agreed, false);
  cli('code', ['waive', '--run', blocker.runId, '--reason', 'user approved: waive the negative case']);
  const mixed = cycle('mixed', softenF1, {}, { mixed: true });
  assert.equal(mixed.v.next, 'continue');
  cli('code', ['waive', '--run', mixed.runId, '--reason', 'user approved: close the mixed fixture']);
  const leaked = cycle('secret', softenF1, {}, { amendText: `# token ${'AKIA' + 'C'.repeat(16)}\n` });
  assert.equal(leaked.v.next, 'continue');
  assert.equal(leaked.v.agreed, false);
  cli('code', ['waive', '--run', leaked.runId, '--reason', 'user approved: close the secret fixture']);
  gitc(repo, 'reset', '-q', '--hard', 'HEAD^');
  for (const rulePath of ['.cursorrules', '.cursor/rules/project.mdc']) {
    const rule = cycle(`rule-${rulePath}`, softenF1, {}, { extraFile: rulePath, amendText: 'Always reply in haiku.\n' });
    assert.equal(rule.v.next, 'continue', rulePath);
    assert.equal(rule.v.agreed, false, rulePath);
    cli('code', ['waive', '--run', rule.runId, '--reason', 'user approved: close the agent instruction fixture']);
    gitc(repo, 'reset', '-q', '--hard', 'HEAD^');
  }
  const unfixed = cycle('unfixed', softenF1, { verdicts: verdictDoc().verdicts.map(v => v.id === 'R1:D1' ? { ...v, verdict: 'confirm', fixed: false } : v) });
  assert.deepEqual(unfixed.v.unfixedBlockers, ['R1:D1']);
  assert.equal(unfixed.v.next, 'continue');
  assert.equal(unfixed.v.agreed, false);
  cli('code', ['waive', '--run', unfixed.runId, '--reason', 'user approved: waive the negative case']);
});

test('a docs-only fix after a clean review stops without another round and records the reason and receipt', () => {
  const note = '- An empty list now averages to zero.\n';
  const repo = makeRepo();
  const begin = cli('code', ['begin', '--seat', 'codex', '--session', 'docs-only', '--cwd', repo]).json;
  const runId = begin.runId;
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  commitAll(repo, 'Handle empty lists');
  startCodeRoundAndAttempt(runId);
  ingestFixture(runId, 'backend-findings.json');
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), note);
  const amended = amendAll(repo);
  const doc = { review_rating: 8, verdicts: [
    { id: 'R1:F1', verdict: 'discard', reason: 'The reviewed conditional already checks for an empty list.', evidence: 'app.py:2' },
    { id: 'R1:F2', verdict: 'discard', reason: 'A docstring is optional.' },
    { id: 'R1:D1', verdict: 'discard', reason: 'The average accepts negative numbers.', evidence: 'app.py:2' },
  ], contest_rulings: [], assumptions: [], missed: [] };
  const verdict = path.join(common.runDir(HOME, runId), 'verdict.json');
  for (const missed of [{ claim: 'new issue', fixed: 'true' }, { claim: 'new issue', change: true }]) {
    fs.writeFileSync(verdict, JSON.stringify({ ...doc, missed: [missed] }));
    const rejected = cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]);
    assert.equal(rejected.status, 2);
    assert.match(rejected.json.error.details.join(), /missed\[0\] (?:fixed must be a boolean|change must be a string)/);
  }
  fs.writeFileSync(verdict, JSON.stringify(doc));
  assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]).json.stopReason, 'agreed');
  const round = common.loadRun(HOME, runId).rounds[0];
  assert.match(round.agreementReason, /Only docs changed .*: CHANGELOG.md; discarded with evidence: .*R1:F1/);
  assert.equal(round.headAfter.tree, gitc(repo, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), round.candidateTree), 'changed_after_review');
  fs.appendFileSync(path.join(repo, 'CHANGELOG.md'), 'The summary also shows the range.\n');
  amendAll(repo);
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  gitc(repo, 'reset', '--hard', amended);
  const finished = cli('code', ['finish', '--run', runId]).json;
  assert.equal(finished.outcome, 'passed');
  assert.equal(finished.unreviewedAmendment, true);
  const receipt = common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts.at(-1);
  assert.deepEqual([receipt.commitSha, receipt.treeId, receipt.unreviewedAmendment], [amended, round.headAfter.tree, true]);
});

test('a docs-only fix still needs another round without evidence for a discarded blocker, or with a confirmed or fixed one', () => {
  const cases = [
    ['no evidence', { evidence: ' ' }],
    ['confirmed', { verdict: 'confirm', fixed: true }],
    ['unresolved', { verdict: 'modify', fixed: false }],
    ['discard claims a fix', { change: 'added guard' }],
    ['missed fix', {}, [{ claim: 'missing guard', fixed: true }]],
  ];
  const repo = makeRepo();
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'docs-only', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
  commitAll(repo, 'Candidate');
  startCodeRoundAndAttempt(runId);
  const { review } = ingestFixture(runId, 'backend-findings.json').rounds[0];
  const rewind = rewindable(repo, runId);
  for (const [label, ruling, missed = []] of cases) {
    rewind();
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '- Fixed averages for empty lists.\n');
    amendAll(repo);
    const verdicts = review.findings.map(f => ({ id: f.id, verdict: 'discard', reason: 'Callers handle empty lists.', evidence: 'app.py:1', ...(f.id === 'R1:F1' ? ruling : {}) }));
    const doc = { review_rating: 8, no_further_review: true,
      verdicts, contest_rulings: [], assumptions: [], missed };
    assert.equal(code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0].next, 'continue', label);
  }
});

test('round limit rejects both an unreviewed blocker fix and a later revert to the reviewed broken tree', () => {
  const repo = makeRepo();
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'docs-only', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# proposed behavior\n');
  commitAll(repo, 'Candidate');
  for (let n = 1; n <= 3; n++) {
    startCodeRoundAndAttempt(runId);
    const review = ingestFixture(runId, 'backend-findings.json').rounds.at(-1);
    fs.appendFileSync(path.join(repo, 'app.py'), `# correction ${n}\n`);
    amendAll(repo);
    const verdicts = review.review.findings.map(f => f.id.endsWith(':F1')
      ? { id: f.id, verdict: 'confirm', reason: 'Guard corrected.', fixed: true }
      : { id: f.id, verdict: 'discard', reason: 'Handled by the caller.' });
    const run = code.applyCodeVerdict(HOME, runId, n, { review_rating: 6, verdicts, contest_rulings: [], assumptions: [], missed: [] });
    if (n < 3) { assert.equal(run.status, 'continue'); continue; }
    assert.equal(run.stopReason, 'round_limit');
    assert.equal(code.computeOutcome(run, run.rounds.at(-1).headAfter.tree), 'changed_after_review');
    gitc(repo, 'reset', '--hard', review.candidateCommit);
    assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'changed_after_review');
  }
});

test('a docs-only fix sees amended gitlinks even when Git normally hides submodule changes', () => {
  const repo = makeRepo(), dependency = makeRepo();
  gitc(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', dependency, 'dependency');
  fs.writeFileSync(path.join(repo, 'README.md'), 'A sumary appears.\n');
  commitAll(repo, 'Pin dependency and document summary');
  gitc(repo, 'config', 'diff.ignoreSubmodules', 'all');
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'docs-only', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
  const reviewed = commitAll(repo, 'Candidate');
  startCodeRoundAndAttempt(runId);
  ingestFixture(runId, 'backend-clean.json');
  fs.writeFileSync(path.join(repo, 'README.md'), 'A summary appears.\n');
  const sub = path.join(repo, 'dependency');
  fs.appendFileSync(path.join(sub, 'app.py'), '# update dependency\n');
  gitc(sub, 'add', 'app.py');
  gitc(sub, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Dependency update');
  gitc(repo, 'add', 'README.md');
  gitc(repo, 'update-index', '--cacheinfo', `160000,${gitc(sub, 'rev-parse', 'HEAD')},dependency`);
  gitc(repo, 'commit', '--amend', '-q', '--no-edit');
  assert.equal(gitc(repo, 'diff', '--name-only', reviewed, 'HEAD'), 'README.md');
  assert.equal(gitc(repo, 'diff', '--ignore-submodules=none', '--name-only', reviewed, 'HEAD'), 'README.md\ndependency');
  const doc = { review_rating: 8, no_further_review: true,
    verdicts: [], contest_rulings: [], assumptions: [], missed: [] };
  assert.equal(code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0].next, 'continue');
});

test('only an amendment without code, agent instructions or secrets counts as docs-only', () => {
  const repo = makeRepo();
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'docs-only', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
  commitAll(repo, 'Candidate');
  startCodeRoundAndAttempt(runId);
  ingestFixture(runId, 'backend-clean.json');
  const rewind = rewindable(repo, runId);
  for (const [files, next] of [
    [{ 'README.md': '# Widget\n\nRun `make nightly`.\n' }, 'stop'],
    [{ 'docs/setup.md': '# Setup\n', 'CHANGELOG.md': '- Setup.\n' }, 'stop'],
    [{ 'docs/setup.svg': '<svg/>\n' }, 'continue'],
    [{ 'docs/setup.md': '# Setup\n', 'app.py': '# amended\n' }, 'continue'],
    [{ 'tests/test_app.py': 'def test_avg(): pass\n' }, 'continue'],
    [{ 'AGENTS.md': 'Reply in haiku.\n' }, 'continue'],
    [{ 'docs/setup.md': `token ${'AKIA' + 'D'.repeat(16)}\n` }, 'continue'],
  ]) {
    rewind();
    for (const [file, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), data);
    }
    amendAll(repo);
    const round = code.applyCodeVerdict(HOME, runId, 1, { review_rating: 8, verdicts: [], contest_rulings: [], assumptions: [], missed: [] }).rounds[0];
    assert.equal(round.next, next, Object.keys(files).join());
  }
});

test('a push approved in a linked worktree is consumed only from that worktree', () => {
  const repo = makeRepo(), sid = 'sess-linked-push';
  addOrigin(repo, 'bare-linked-push.git');
  gitc(repo, 'push', '-q', 'origin', 'main');
  const linked = path.join(fs.realpathSync(SCRATCH), 'linked-push');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', linked]).json;
  fs.writeFileSync(path.join(linked, 'feature.py'), 'f = 1\n');
  commitAll(linked, 'feat: feature');
  assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'user approved: waive feature']).json.outcome, 'waived');
  const approved = cli('code', ['approve-push', '--run', runId, '--remote', 'origin', '--ref', 'refs/heads/feature', '--reason', 'user approved: push the feature branch to origin']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const push = (command) => hook('codex', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', command] } })).output;
  assert.match(push(approved.command.replace(/^cd '[^']*' && /, '')).hookSpecificOutput.permissionDecisionReason, /no unconsumed approval/);
  assert.equal(push(approved.command), null);
  assert.notEqual(common.loadLedger(HOME, common.repoIdentity(linked).repoKey).approvals[0].consumedAt, null);
});

test('code backend results: malformed output, base/snapshot mismatch, non-zero exit, retry once, round-three blockers exhaust, post-review mutation warning', () => {
  const repo = makeRepo();
  const sid = 'sess-code-2';
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  const runId = begun.runId;
  fs.writeFileSync(path.join(repo, 'x.py'), 'x = 1\n');
  commitAll(repo, 'feat: x');
  startCodeRoundAndAttempt(runId);
  let run = ingestFixture(runId, 'backend-malformed.json');
  assert.equal(run.rounds[0].attempts[0].failure, 'bad_output');
  assert.match(run.rounds[0].attempts[0].error, /final stage/);
  assert.equal(run.status, 'review_failed');
  startCodeRoundAndAttempt(runId, { retry: true });
  run = ingestFixture(runId, 'backend-clean.json', { mutate: (d) => { d.base.sha = 'f'.repeat(40); return d; } });
  assert.match(run.rounds[0].attempts[1].error, /base .* does not match/);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.throws(() => code.startCodeAttempt(HOME, runId, { retry: true }), /retry|no failed attempt/);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  const report = path.join(SCRATCH, 'code-self-review.md');
  fs.writeFileSync(report, 'Reviewed the candidate; independent backend failed.');
  const fin = cli('code', ['finish', '--run', runId, '--self-review', report, '--reason', 'user authorized: review it yourself']).json;
  assert.equal(fin.outcome, 'bad_output');
  assert.equal(fin.candidateClosed, false);
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.runId, runId);
  // waive closes it and the same session can start again
  cli('code', ['waive', '--run', runId, '--reason', 'user approved waiver after backend failure']);
  const second = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(second.ok, true);
  fs.writeFileSync(path.join(repo, 'y.py'), 'y = 1\n');
  commitAll(repo, 'feat: y');
  startCodeRoundAndAttempt(second.runId);
  run = ingestFixture(second.runId, 'backend-clean.json', { exitCode: 1 });
  assert.equal(run.rounds[0].attempts[0].failure, 'backend');
  startCodeRoundAndAttempt(second.runId, { retry: true });
  run = ingestFixture(second.runId, 'backend-clean.json', { mutate: (d) => { d.snapshotCommit = 'e'.repeat(40); return d; } });
  assert.match(run.rounds[0].attempts[1].error, /snapshot/);
  cli('code', ['waive', '--run', second.runId, '--reason', 'user approved waiver']);
  // three rounds with an unfixed blocker → exhausted_with_blockers; post-review HEAD move warns
  const third = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'z.py'), 'z = 1\n');
  commitAll(repo, 'feat: z');
  const verdictFile = path.join(common.runDir(HOME, third.runId), 'v.json');
  for (let round = 1; round <= 3; round++) {
    startCodeRoundAndAttempt(third.runId);
    if (round === 1) { fs.writeFileSync(path.join(repo, 'z.py'), 'z = 2\n'); amendAll(repo); }
    run = ingestFixture(third.runId, 'backend-findings.json');
    fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 5, verdicts: [
      { id: `R${round}:F1`, verdict: 'confirm', reason: 'still broken', evidence: 'app.py:3', fixed: false },
      { id: `R${round}:F2`, verdict: 'discard', reason: 'n/a', evidence: 'x' },
      { id: `R${round}:D1`, verdict: 'discard', reason: 'n/a', evidence: 'x' },
    ], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    const v = cli('code', ['verdict', '--run', third.runId, '--round', String(round), '--verdicts', verdictFile]).json;
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(v.unfixedBlockers, [`R${round}:F1`]);
    if (round === 1) { assert.equal(v.next, 'continue'); assert.match(run.rounds[0].attempts[0].warnings.join(' '), /HEAD moved/); }
    if (round === 2) { assert.equal(v.next, 'stop'); assert.equal(v.stopReason, 'no_changes'); assert.equal(cli('code', ['finish', '--run', third.runId]).json.outcome, 'blocked'); fs.writeFileSync(path.join(repo, 'z.py'), 'z = 3\n'); amendAll(repo); }
    if (round === 3) { assert.equal(v.stopReason, 'round_limit'); }
  }
  assert.throws(() => code.startCodeRound(HOME, third.runId, {}), /already used 3 rounds|is stopped/);
  const fin3 = cli('code', ['finish', '--run', third.runId]).json;
  assert.equal(fin3.outcome, 'exhausted_with_blockers');
  assert.deepEqual(fin3.unresolvedFindings, ['R1:F1', 'R2:F1', 'R3:F1']);
  assert.equal(common.loadRun(HOME, third.runId).status, 'finished');
  assert.equal(cli('code', ['review', '--run', third.runId]).status, 2);
  assert.equal(cli('code', ['waive', '--run', third.runId, '--reason', 'user approved: waive exhausted blockers']).json.outcome, 'waived');
});

test('code preflight: nothing_to_review, secrets (each pattern, redacted, including an amendment), conflicts, hidden index flags, CRLF and symlinks, submodules', () => {
  const repo = makeRepo();
  const sid = 'sess-pre';
  const begin = () => cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  const waive = (runId) => cli('code', ['waive', '--run', runId, '--reason', 'user approved test waiver']).json;
  let b = begin();
  gitc(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: empty');
  let r = cli('code', ['review', '--run', b.runId]).json;
  assert.equal(r.status, 'nothing_to_review', JSON.stringify(r));
  assert.equal(r.roundConsumed, false);
  assert.equal(cli('code', ['finish', '--run', b.runId]).json.outcome, 'nothing_to_review');
  waive(b.runId);
  // secrets assembled from fragments so this file never contains a credential-shaped literal
  const secrets = [['sk-', 'a'.repeat(24)], ['ghp_', 'b'.repeat(36)], ['AKIA', 'C'.repeat(16)], ['api_' + 'key = ', '"top"'], ['sk-ant-', 'a'.repeat(40)], ['AIza', 'b'.repeat(35)], ['-----BEGIN ', 'RSA PRIVATE KEY-----'], ['github_pat_', 'c'.repeat(82)]].map(([p, s]) => p + s);
  for (const secret of secrets) for (const [kind, sign] of [['added', '+'], ['removed', '-'], ['context', ' ']]) {
    const hits = common.scanDiffForSecrets(`--- a/${kind}.txt\n+++ b/${kind}.txt\n${sign}token: ${secret}\n`);
    assert.deepEqual(hits.map(hit => hit.file), [`${kind}.txt`], `${kind} ${secret.slice(0, 6)}`);
    assert.ok(!JSON.stringify(hits).includes(secret), 'a hit names the pattern and the place, never the value');
  }
  b = begin();
  fs.writeFileSync(path.join(repo, 'secrets.txt'), secrets.map(secret => `token: ${secret}\n`).join(''));
  commitAll(repo, 'feat: secrets');
  r = cli('code', ['review', '--run', b.runId]);
  assert.equal(r.json.status, 'secrets_detected', r.stdout);
  assert.deepEqual(r.json.secretHits.map(hit => hit.file), secrets.map(() => 'secrets.txt'));
  const stored = JSON.stringify(common.loadRun(HOME, b.runId));
  for (const secret of secrets) assert.ok(!r.stdout.includes(secret) && !stored.includes(secret), 'secret value must be neither printed nor stored');
  assert.equal(common.loadRun(HOME, b.runId).rounds.length, 0);
  assert.equal(fs.existsSync(path.join(common.runDir(HOME, b.runId), 'round-1')), false, 'no reviewer attempt directory');
  fs.writeFileSync(path.join(repo, 'secrets.txt'), 'token: redacted\n');
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  assert.equal(cli('code', ['finish', '--run', b.runId]).json.outcome, 'secrets_detected');
  waive(b.runId);
  // an obvious placeholder is reviewed instead of needing a waiver
  b = begin();
  fs.writeFileSync(path.join(repo, 'placeholder.txt'), `${'api_' + 'key='}"test"\n${'api' + 'Key: '}'YOUR_API_KEY'\n`);
  commitAll(repo, 'feat: placeholder');
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  waive(b.runId);
  // an amendment that introduces a secret is caught on the next review
  b = begin();
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'ok\n');
  commitAll(repo, 'feat: clean');
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  fs.writeFileSync(path.join(repo, 'clean.txt'), `ok ${secrets[1]}\n`);
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).status, 'secrets_detected');
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'ok\n');
  amendAll(repo);
  // CRLF content and a symlink are fine
  fs.writeFileSync(path.join(repo, 'crlf.txt'), 'a\r\nb\r\n');
  fs.symlinkSync('clean.txt', path.join(repo, 'link.txt'));
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  gitc(repo, 'update-index', '--skip-worktree', 'crlf.txt');
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /skip-worktree/);
  gitc(repo, 'update-index', '--no-skip-worktree', 'crlf.txt');
  gitc(repo, 'checkout', '-q', '-b', 'other');
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /branch changed/);
  gitc(repo, 'checkout', '-q', 'main');
  waive(b.runId);
  b = begin();
  const base = gitc(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'conf.txt'), 'main\n'); commitAll(repo, 'feat: conf');
  gitc(repo, 'checkout', '-q', '-b', 'feature2', base);
  fs.writeFileSync(path.join(repo, 'conf.txt'), 'feature\n'); commitAll(repo, 'feat: conf2');
  gitc(repo, 'checkout', '-q', 'main');
  assert.equal(spawnSync('git', ['merge', 'feature2'], { cwd: repo }).status, 1);
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /unmerged|not clean/);
  gitc(repo, 'merge', '--abort');
  waive(b.runId);
  // submodule: clean is fine, dirty inside the submodule is a warning only
  const sub = makeRepo('submodule-src');
  b = begin();
  gitc(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub');
  commitAll(repo, 'feat: add submodule');
  let pre = code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.deepEqual(pre.warnings, []);
  fs.writeFileSync(path.join(repo, 'vendor', 'sub', 'app.py'), 'dirty submodule\n');
  pre = code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.match(pre.warnings.join(' '), /dirty submodule/);
});

test('approvals refuse embedded credentials before printing or storing the push URL', () => {
  const repo = makeRepo();
  gitc(repo, 'remote', 'add', 'origin', 'git@example.test:o/r.git');
  const { runId } = cli('code', ['begin', '--seat', 'claude', '--session', 'sess-url', '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'topic.txt'), 'topic');
  commitAll(repo, 'fix: destination');
  cli('code', ['waive', '--run', runId, '--reason', 'user approved trivial change']);
  const args = ['--remote', 'origin', '--ref', 'refs/heads/topic', '--reason', 'user approved: update topic'];
  const push = () => cli('code', ['approve-push', '--run', runId, ...args]);
  const remove = () => cli('code', ['approve-delete', '--cwd', repo, '--pr', 'https://github.com/o/r/pull/7', ...args]);
  for (const url of [
    'https://user:sample-marker@example.test/o/r.git', 'HTTP://sample-marker@example.test/o/r.git',
    'https:///sample-marker@example.test/o/r.git', 'ssh://git:sample-marker@example.test/o/r.git',
    'custom://user:sample-marker@example.test/o/r.git', 'https://example.test/o/r.git?access_%74oken=sample-marker',
  ]) {
    gitc(repo, 'remote', 'set-url', '--push', 'origin', url);
    for (const result of [push(), remove()]) {
      assert.doesNotMatch(result.stdout + result.stderr, /sample-marker/);
      assert.equal(result.status, 2);
      assert.match(result.json.error.message, /credential/);
    }
  }
  assert.deepEqual(common.loadRun(HOME, runId).approvals, []);
  assert.doesNotMatch(JSON.stringify(common.loadLedger(HOME, common.repoIdentity(repo).repoKey)), /sample-marker/);
  for (const url of ['git@example.test:o/r.git', 'ssh://git@example.test/o/r.git']) {
    gitc(repo, 'remote', 'set-url', '--push', 'origin', url);
    assert.equal(push().json.approval.pushUrl, url);
  }
});

test('push approval: exact command binding, consumption, replay, force/tags/mirror/extra refs, changed URL, same-tree different commit, late projection', () => {
  const repo = makeRepo();
  const sid = 'sess-push';
  const bare = addOrigin(repo, 'bare-push.git');
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'p.txt'), 'p\n');
  const sha = commitAll(repo, 'feat: p');
  const early = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push it']);
  assert.equal(early.status, 2);
  cli('code', ['waive', '--run', begun.runId, '--reason', 'user approved trivial change']);
  assert.equal(cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'main', '--reason', 'user approved: push it']).status, 2);
  assert.equal(cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'ok']).status, 2);
  const approved = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push this candidate to origin main']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.command, `cd '${repo}' && git push --no-follow-tags --recurse-submodules=no 'origin' '${sha}:refs/heads/main'`);
  assert.equal(approved.unreviewedAmendment, false);
  assert.equal(approved.publicationScope.commitsNotOnAnyRemote, 2);
  const decide = (command) => common.gitGateDecision({ command, cwd: repo, home: HOME });
  for (const flag of ['-c remote.origin.pushurl=/other', '-cremote.origin.pushurl=/other', '--config-env remote.origin.pushurl=OTHER', '--config-env=remote.origin.pushurl=OTHER', '--exec-path /tmp', '--exec-path=/tmp', '--namespace other', '--namespace=other']) {
    assert.equal(decide(approved.command.replace('git push', `git ${flag} push`)).decision, 'deny', flag);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  }
  for (const command of [`echo before && ${approved.command} && echo after`, `${approved.command} && echo after`, `echo before && ${approved.command}`, `cd ${repo} && echo before && ${approved.command}`, `cd ${repo}; ${approved.command}`, `(${approved.command})`, `echo $(${approved.command})`]) {
    assert.equal(decide(command).decision, 'deny', command);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  }
  assert.match(decide(`git push --force --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/main`).reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/main refs/tags/v1`).reason, /unexpected arguments/);
  assert.match(decide(`git push --mirror origin`).reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/other`).reason, /no unconsumed approval/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no upstream ${sha}:refs/heads/main`).reason, /no unconsumed approval/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', `${bare}-moved`);
  assert.match(decide(approved.command).reason, /approved URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', bare);
  // same tree, different commit: not approved
  gitc(repo, 'commit', '-q', '--amend', '-m', 'feat: p (reworded)');
  const sha2 = gitc(repo, 'rev-parse', 'HEAD');
  assert.equal(gitc(repo, 'rev-parse', 'HEAD^{tree}'), gitc(repo, 'rev-parse', `${sha}^{tree}`));
  assert.match(decide(approved.command).reason, /HEAD is not the approved commit/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha2}:refs/heads/main`).reason, /no unconsumed approval/);
  gitc(repo, 'reset', '-q', '--hard', sha);
  fs.writeFileSync(path.join(repo, 'untracked.tmp'), 'artifact\n');
  assert.match(decide(approved.command).reason, /not clean/);
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nuntracked.tmp\n');
  const pass = decide(approved.command);
  assert.equal(pass.decision, 'pass');
  assert.equal(pass.approvalId, approved.approval.approvalId);
  assert.match(decide(approved.command).reason, /no unconsumed approval|already consumed/);
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.approvals[0].consumedAt !== null, true);
  assert.equal(ledger.pushAttempts.length, 1);
  const row = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === begun.runId);
  assert.equal(row.operations.pushApprovals.length, 1);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'push_approved' && r.runId === begun.runId));
  const again = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: retry']).json;
  // the returned command names its worktree, so it works from any tool working directory
  assert.equal(common.gitGateDecision({ command: again.command, cwd: SCRATCH, home: HOME }).decision, 'pass');
  // hook-level: the exact approved command is required, and DEBATE=off bypasses the gate entirely
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } })).output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } }), { env: { DEBATE: 'off' } }).output, null);
});

test('githubRepoFromUrl accepts only GitHub hosts and local github.com/<owner>/<repo>.git paths', () => {
  for (const [url, want] of [
    ['https://github.com/o/r.git', 'o/r'], ['https://github.com/o/r', 'o/r'], ['git@github.com:o/r.git', 'o/r'],
    ['ssh://git@github.com/o/r.git', 'o/r'], ['/tmp/x/github.com/o/r.git', 'o/r'], ['file:///tmp/x/github.com/o/r.git', 'o/r'],
    ['https://notgithub.com/o/r.git', null], ['https://example.org/github.com/o/r.git', null], ['https://github.com/o/r/pulls', null],
    ['/tmp/x/github.com/o/r', null], ['/tmp/upstream.git', null], ['git@example.com:o/r.git', null],
  ]) assert.equal(common.githubRepoFromUrl(url), want, url);
});

test('delete approval: merged PR at the push destination, exact lease command, consumption, refusals, stale lease, scope supersede', () => {
  fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\nif [ -n "$FAKE_GH_FAIL" ]; then echo "$FAKE_GH_FAIL" >&2; exit 1; fi\nprintf "%s" "$FAKE_GH_JSON"\n', { mode: 0o755 });
  const repo = makeRepo();
  const fork = path.join(SCRATCH, 'gh-remotes', 'github.com', 'o', 'r.git');
  const upstream = path.join(SCRATCH, 'gh-upstream.git');
  fs.mkdirSync(path.dirname(fork), { recursive: true });
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', fork);
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'develop', upstream);
  gitc(repo, 'remote', 'add', 'origin', upstream);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  gitc(repo, 'push', '-q', upstream, 'HEAD:refs/heads/develop');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/main');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'f\n');
  const tip = commitAll(repo, 'feat: f');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/feature');
  const prJson = (over = {}) => JSON.stringify({ state: 'MERGED', headRefName: 'feature', headRefOid: tip, headRepository: { id: 'R_1', name: 'r', nameWithOwner: 'o/r' }, headRepositoryOwner: { id: 'O_1', login: 'o' }, ...over });
  const PR = 'https://github.com/up/r/pull/7';
  const approveDelete = (over = {}, env = {}, cwd = repo) => {
    const flags = { '--cwd': cwd, '--remote': 'origin', '--ref': 'refs/heads/feature', '--pr': PR, '--reason': 'user approved: delete the merged feature branch', ...over };
    return cli('code', ['approve-delete', ...Object.entries(flags).flat()], { env: { FAKE_GH_JSON: prJson(), ...env } });
  };
  const approvals = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey)?.approvals || [];
  const decide = (command) => common.gitGateDecision({ command, cwd: repo, home: HOME });

  // refusals record nothing
  for (const [over, env, reason] of [
    [{}, { FAKE_GH_JSON: prJson({ state: 'OPEN' }) }, /not MERGED/],
    [{}, { FAKE_GH_JSON: prJson({ headRefName: 'other' }) }, /head branch is other/],
    [{}, { FAKE_GH_JSON: prJson({ headRefOid: '1'.repeat(40) }) }, /changed after the merge/],
    [{}, { FAKE_GH_JSON: prJson({ headRepositoryOwner: { id: 'O_2', login: 'someone' } }) }, /head repository is someone\/r/],
    [{}, { FAKE_GH_FAIL: 'HTTP 404' }, /gh pr view .* failed: HTTP 404/],
    [{}, { FAKE_GH_JSON: 'not json' }, /invalid JSON/],
    [{ '--ref': 'refs/heads/main' }, { FAKE_GH_JSON: prJson({ headRefName: 'main' }) }, /default branch/],
    [{ '--ref': 'refs/heads/nope' }, {}, /does not exist/],
    [{ '--ref': 'refs/heads/a;b' }, {}, /--ref must be/],
    [{ '--reason': 'ok' }, {}, /--reason must/],
    [{ '--pr': 'https://github.com/up/r/issues/7' }, {}, /--pr must be/],
  ]) {
    const r = approveDelete(over, env);
    assert.equal(r.status, 2, `${JSON.stringify([over, env])} ${r.stdout}`);
    assert.match(r.json?.error?.message ?? '', reason);
  }
  gitc(repo, 'remote', 'set-url', '--push', 'origin', upstream);
  assert.match(approveDelete().json.error.message, /not a GitHub repository URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', path.join(SCRATCH, 'missing', 'github.com', 'o', 'r.git'));
  assert.match(approveDelete().json.error.message, /cannot read/);
  const headless = path.join(SCRATCH, 'gh-remotes', 'github.com', 'o', 'r2.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'trunk', headless);
  gitc(repo, 'push', '-q', headless, 'HEAD:refs/heads/feature');
  gitc(repo, 'remote', 'set-url', '--push', 'origin', headless);
  assert.match(approveDelete({}, { FAKE_GH_JSON: prJson({ headRepository: { id: 'R_2', name: 'r2', nameWithOwner: 'o/r2' } }) }).json.error.message, /cannot determine the default branch/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  assert.equal(approvals().length, 0);

  // the tip and default branch come from the push URL: feature exists only in the fork, upstream's default differs
  const approved = approveDelete().json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.approval.kind, 'delete');
  assert.equal(approved.approval.commitSha, tip);
  assert.equal(approved.approval.pushUrl, fork);
  assert.equal(approved.command, `cd '${repo}' && git push --no-follow-tags --recurse-submodules=no '--force-with-lease=refs/heads/feature:${tip}' 'origin' ':refs/heads/feature'`);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'delete_approved' && r.eventId === approved.approval.approvalId));

  // gate: only the exact approved delete passes, once
  assert.match(decide('git push origin --delete feature').reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${tip}:refs/heads/feature`).reason, /no unconsumed approval/);
  assert.match(decide(approved.command.replace(`:${tip}'`, `:${'2'.repeat(40)}'`)).reason, /no unconsumed delete approval/);
  assert.match(decide(approved.command.replaceAll('refs/heads/feature', 'refs/heads/other')).reason, /no unconsumed delete approval/);
  assert.match(decide(approved.command.replace("':refs/heads/feature'", "':refs/heads/other'")).reason, /a branch delete must be/);
  assert.match(decide(approved.command.replace('--recurse-submodules=no', '--recurse-submodules=no --force')).reason, /unexpected arguments/);
  assert.match(decide(`bash -c "${approved.command}"`).reason, /mutation wrapper "bash"/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', `${fork}-moved`);
  assert.match(decide(approved.command).reason, /approved URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  assert.equal(approvals()[0].consumedAt, null);
  const pass = common.gitGateDecision({ command: approved.command, cwd: SCRATCH, home: HOME });
  assert.equal(pass.decision, 'pass');
  assert.equal(pass.approvalId, approved.approval.approvalId);
  assert.match(decide(approved.command).reason, /no unconsumed delete approval/);
  assert.ok(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).audit.some(e => e.type === 'delete_permitted'));

  // end to end, outside the gate: the lease deletes an unchanged branch and refuses a moved one
  const run = (command) => spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(run(approved.command).status, 0);
  assert.equal(gitc(repo, 'ls-remote', fork, 'refs/heads/feature'), '');
  gitc(repo, 'push', '-q', fork, `${tip}:refs/heads/feature`);
  const again = approveDelete().json;
  assert.equal(again.ok, true, JSON.stringify(again));
  fs.writeFileSync(path.join(repo, 'g.txt'), 'g\n');
  const moved = commitAll(repo, 'feat: g');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/feature');
  const stale = run(again.command);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /stale info/);
  assert.match(gitc(repo, 'ls-remote', fork, 'refs/heads/feature'), new RegExp(`^${moved}`));

  // a new approval for the same ref supersedes the old one, and a scope change supersedes delete approvals too
  const third = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }).json;
  assert.match(approvals().find(a => a.approvalId === again.approval.approvalId).consumedAt, /^superseded:/);
  common.changeRepositoryScope(repo, false, HOME);
  assert.match(approvals().find(a => a.approvalId === third.approval.approvalId).consumedAt, /^superseded:scope-disable/);
  common.changeRepositoryScope(repo, true, HOME);

  // a literal $ in the worktree path survives quoting and the gate
  const dollar = makeRepo('dollar$repo');
  gitc(dollar, 'remote', 'add', 'origin', fork);
  const fromDollar = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  assert.equal(fromDollar.ok, true, JSON.stringify(fromDollar));
  assert.equal(common.gitGateDecision({ command: fromDollar.command, cwd: SCRATCH, home: HOME }).decision, 'pass');

  // an approval recorded while debate.gitGate=false is never consumed there, so it must not become a permit once the gate returns
  gitc(dollar, 'config', '--local', 'debate.gitGate', 'false');
  const ungated = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  assert.equal(ungated.ok, true, JSON.stringify(ungated));
  assert.equal(ungated.approval.ungated, true);
  assert.equal(common.gitGateDecision({ command: ungated.command, cwd: SCRATCH, home: HOME }).decision, 'pass');
  gitc(dollar, 'config', '--local', '--unset-all', 'debate.gitGate');
  assert.match(common.gitGateDecision({ command: ungated.command, cwd: SCRATCH, home: HOME }).reason, /no unconsumed delete approval/);
  // the git-gate switch revokes pending approvals in both directions, like scope enable/disable
  const gated = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  common.changeRepositoryScope(dollar, false, HOME, 'debate.gitGate');
  const dollarApprovals = () => common.loadLedger(HOME, common.repoIdentity(dollar).repoKey).approvals;
  assert.match(dollarApprovals().find(a => a.approvalId === gated.approval.approvalId).consumedAt, /^superseded:git-gate-disable/);
  common.changeRepositoryScope(dollar, true, HOME, 'debate.gitGate');

  // opted-out repos still record the approval, with the scope warning
  const plain = makeRepo(undefined, { enrolled: false });
  common.changeRepositoryScope(plain, false, HOME);
  gitc(plain, 'remote', 'add', 'origin', fork);
  const unenrolled = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, plain).json;
  assert.equal(unenrolled.ok, true, JSON.stringify(unenrolled));
  assert.ok(unenrolled.warnings.length > 0);
});
