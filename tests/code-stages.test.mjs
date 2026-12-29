// Which reviewer stages a candidate or standalone review runs, end to end with stub reviewers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL, BLOCKER, BOTH, NOTE, PATCH, dispositions, disputed, payloads, setup } from './helpers/code-stages.mjs';

test('a patch on a minor, confirmed finding does not start the final stage of a candidate review', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads({ ...NOTE, ...PATCH }) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, BOTH);
  assert.equal(doc.runStatus, 'awaiting_verdict');
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.severity, f.recommendation]), [['R1:F1', 'agreed', 'non-blocking', 'guard b']]);
  assert.doesNotMatch(JSON.stringify(doc), /suggestion|a \/ b : 0/, 'the agent never gets the patch');
});

test('the judge runs only when it is on and the reviewers really disagree', (t) => {
  const s = setup(t);
  const restore = s.snapshot();
  const review = (config, answers) => {
    restore();
    s.configure(config);
    s.rules({ payloads: answers });
    const { calls, doc } = s.review();
    return { calls, doc, result: [calls, dispositions(doc)] };
  };
  assert.deepEqual(review({}, payloads(BLOCKER)).result, [BOTH, [['R1:F1', 'agreed', 'blocking']]]);
  const answers = payloads(BLOCKER, 'downgrade');
  answers.debate.verdicts[0].severity = 'non-blocking';
  const lowered = review({}, answers);
  assert.deepEqual(lowered.result, [BOTH, [['R1:F1', 'agreed', 'non-blocking']]]);
  assert.equal(lowered.doc.findings[0].debateNote, 'Lowered from blocking by the second reviewer: checked', 'the agent is told');
  assert.deepEqual(review({}, disputed(BLOCKER)).calls, ALL);
  const contested = [BOTH, [['R1:F1', 'contested', 'blocking']]];
  assert.deepEqual(review({ judge: undefined }, disputed(BLOCKER)).result, contested, 'off by default');
  const lanes = { 'review-final': { cli: 'codex', model: 'by-hand' } };
  assert.deepEqual(review({ judge: undefined, lanes }, disputed(BLOCKER)).calls, [...BOTH, 'final:by-hand'], 'naming a judge turns it on');
  assert.deepEqual(review({ mode: 'pair' }, disputed(BLOCKER)).result, contested, 'two reviewers without the judge');
});

test('with one reviewer, only the Lead reviews every round, also when it still sees an earlier blocker', (t) => {
  const s = setup(t);
  s.configure({ mode: 'single', challenger: undefined });
  s.rules({ payloads: payloads(BLOCKER) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, ['main:lead']);
  assert.deepEqual([dispositions(doc), doc.findings[0].debateVerdict], [[['R1:F1', 'agreed', 'blocking']], null]);
  assert.deepEqual(Object.keys(s.run().rounds[0].attempts[0].reviewers), ['main']);
  s.fix(false);
  const again = payloads(NOTE);
  again.main = { ...again.main, findings: [], prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'app.js:1 still divides' }] };
  s.rules({ payloads: again });
  const second = s.review();
  assert.deepEqual(second.calls, ['main:lead'], second.stderr);
  assert.deepEqual(s.run().rounds[1].review.priorBlockers.map(p => [p.id, p.status]), [['R1:F1', 'still_present']]);
  assert.equal(s.run().warnings.some(w => /only one reviewer ran/.test(w)), false, 'the user chose it');
});

test('with one reviewer, a second reviewer the user resumes with runs for that review', (t) => {
  const s = setup(t);
  s.configure({ mode: 'single' });
  s.rules({ payloads: payloads(NOTE), crash: ['main'] });
  s.review();
  s.review(['--retry']);
  s.rules({ payloads: payloads(NOTE) });
  const refused = s.review(['resume', '--final-lane', 'review-final']);
  assert.deepEqual(refused.calls, []);
  assert.match(refused.stdout, /--final-lane needs a second reviewer/);
  assert.equal(s.run().rounds[0].attempts.length, 2, 'the refused resume used nothing up');
  assert.deepEqual(s.review(['resume', '--debate-lane', 'review-debate']).calls, BOTH);
});

test('review --local uses one reviewer, two, or the judge, and skips final for an agreed minor finding unless it has a patch', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads(NOTE) });
  const skipped = s.standalone();
  assert.deepEqual([skipped.calls, skipped.hasFinalDir, skipped.final.shortCircuited, skipped.final.seconds], [BOTH, false, true, 0]);
  s.rules({ payloads: payloads({ ...NOTE, ...PATCH }) });
  const shown = s.standalone();
  assert.deepEqual([shown.calls, shown.final.shortCircuited], [ALL, undefined]);
  s.rules({ payloads: disputed(BLOCKER) });
  assert.deepEqual(s.standalone().calls, ALL);
  s.configure({ mode: 'pair' });
  assert.deepEqual(s.standalone().calls, [...BOTH, 'final:lead'], 'nobody rules on the findings afterwards, so the Lead does');
  s.configure({ mode: 'single', challenger: undefined });
  const single = s.standalone();
  assert.deepEqual([single.calls, single.final.shortCircuited, single.debate.skipped], [['main:lead'], true, true]);
  assert.match(single.stdout, /reviewer `codex`/);
  assert.doesNotMatch(single.stdout, /both reviewers|second/);
  assert.match(single.stdout, /\*\*P1\.\*\* b can be zero/);
  assert.deepEqual(s.standalone('--debate', 'claude').calls.map(call => call.split(':')[0]), ['main', 'debate', 'final'], 'a second reviewer on the command line runs once');
});

test('one reviewer checks the first round of a docs-only or tests-only change, and a blocker brings in the second', (t) => {
  for (const [file, kind] of [['docs/setup.md', 'docs'], ['tests/app.test.js', 'tests'], ['AGENTS.md', null]]) {
    const s = setup(t, { file });
    const finding = kind === 'docs' ? { ...BLOCKER, file } : { ...NOTE, file };
    s.rules({ payloads: payloads(finding) });
    const { calls, doc } = s.review();
    assert.deepEqual(calls, kind ? ['main:lead'] : BOTH, file);
    assert.deepEqual(dispositions(doc), [['R1:F1', 'agreed', finding.severity]]);
    assert.equal(doc.findings[0].debateVerdict, kind ? null : 'confirm');
    assert.equal(s.run().warnings.some(w => w === `round 1: only one reviewer ran, because the change only touches ${kind}`), Boolean(kind));
    if (kind === 'docs') {
      s.fix();
      assert.deepEqual(s.review().calls, BOTH, 'a blocker brings the second reviewer in');
    }
  }
});
