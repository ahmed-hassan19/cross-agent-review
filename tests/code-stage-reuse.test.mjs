// Stage reuse across retries and resumes, and stale-stage invalidation guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRun, statsRowFromRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { findReusableStage } from '../skills/cross-agent-review/scripts/review.mjs';
import { makeTmp } from './helpers/repo.mjs';
import { ALL, BLOCKER, BOTH, disputed, payloads, setup } from './helpers/code-stages.mjs';

const reused = doc => doc.agents.filter(a => a.reusedFromAttempt).map(a => `${a.stage}<${a.reusedFromAttempt}`);

test('a retry reuses the stages that finished before one failed', async (t) => {
  await t.test('after one invalid field in the debate answer', (t) => {
    const s = setup(t);
    s.rules({ payloads: payloads(BLOCKER, 'maybe') });
    const failed = s.review();
    assert.deepEqual(failed.calls, BOTH);
    assert.equal(failed.doc.failureDetails.failureClass, 'bad_output');
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['--retry']);
    assert.deepEqual(calls, ['debate:rival', 'final:judge']);
    assert.equal(doc.runStatus, 'awaiting_verdict');
    assert.deepEqual(reused(doc), ['main<1']);
    assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.lane]), [['R1:F1', 'agreed', 'review-main']]);
    assert.deepEqual([doc.usage.input, doc.usage.output, doc.tokensComplete], [57, 13, true], 'the reused stage used no new tokens');
    const dir = path.join(doc.artifacts.attemptDir, 'backend', 'main');
    assert.equal(path.dirname(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')).eventsPath), dir, 'artifacts point into the new attempt');
  });
  await t.test('after the final stage crashed, also through a later resume, and counts each stage once', (t) => {
    const s = setup(t);
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    assert.deepEqual(s.review().calls, ALL);
    assert.deepEqual(s.review(['--retry']).calls, ['final:judge']);
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['resume']);
    assert.deepEqual(calls, ['final:judge']);
    assert.deepEqual(reused(doc), ['main<1', 'debate<1']);
    const { agents, tokens } = statsRowFromRun(s.run());
    assert.deepEqual(agents.map(a => a.stage), ['main', 'debate', 'final', 'final', 'final']);
    assert.deepEqual([tokens.reviewerKnown.input, tokens.reviewerKnown.output], [107, 23]);
  });
  await t.test('and keeps the fallback that answered', (t) => {
    const s = setup(t);
    s.configure({ fallbackLanes: { 'review-main': ['spare'] } });
    s.rules({ payloads: disputed(BLOCKER), limited: ['lead'], crash: ['debate'] });
    assert.deepEqual(s.review().calls, ['main:lead', 'main:spare', 'debate:rival']);
    s.rules({ payloads: disputed(BLOCKER), limited: ['lead'] });
    const { calls, doc } = s.review(['--retry']);
    assert.deepEqual(calls, ['debate:rival', 'final:judge']);
    assert.equal(doc.agents.find(a => a.stage === 'main').lane, 'spare');
  });
});

test('a retry never reuses a stale stage', async (t) => {
  const shared = setup(t);
  shared.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
  assert.deepEqual(shared.review().calls, ALL);
  const restore = shared.snapshot();
  const failFinal = () => {
    restore();
    shared.rules({ payloads: disputed(BLOCKER) });
    return shared;
  };

  await t.test('when a reviewer changed', () => {
    const s = failFinal();
    s.configure({ challenger: { cli: 'claude', model: 'other' } });
    assert.deepEqual(s.review(['--retry']).calls, ['debate:other', 'final:judge']);
  });
  await t.test('when an earlier answer changed', () => {
    const s = failFinal();
    s.configure({ lead: { cli: 'codex', model: 'other' } });
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }) });
    assert.deepEqual(s.review(['--retry']).calls, ['main:other', 'debate:rival', 'final:judge']);
  });
  await t.test('when a review option changed', () => {
    const s = failFinal();
    s.configure({ options: { webLookup: false } });
    assert.deepEqual(s.review(['--retry']).calls, ALL);
  });
  await t.test('when the inputs changed', () => {
    const s = failFinal();
    assert.deepEqual(s.review(['--retry'], { DEBATE_REVIEW_CONTEXT_INDEX: '0' }).calls, ALL);
  });
  await t.test('when the stated intent changed, but reuses it when the intent is the same', (t) => {
    const s = setup(t);
    const plan = (runId, finalBody) => { createRun(s.home, { schema: 'debate.run.v1', kind: 'plan', runId, status: 'finished', rounds: [], plan: { finalBody } }); return runId; };
    const [first, second] = [plan('11111111-1111-4111-8111-111111111111', '# Return zero for zero'), plan('22222222-2222-4222-8222-222222222222', '# Throw for zero')];
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    assert.deepEqual(s.review(['--plan-run', first]).calls, ALL);
    assert.deepEqual(s.review(['--retry']).calls, ['final:judge'], 'the random tag around the intent does not count');
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ ...s.run(), code: { ...s.run().code, planRunId: second } }));
    s.rules({ payloads: disputed(BLOCKER) });
    assert.deepEqual(s.review(['resume']).calls, ALL);
  });
  await t.test('when the user resumes with another lane', () => {
    const s = failFinal();
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }), crash: ['final'] });
    s.review(['--retry']);
    assert.deepEqual(s.review(['resume', '--main-lane', 'spare']).calls, ['main:spare', 'debate:rival', 'final:judge']);
  });
  await t.test('when an attempt broke the read-only rule', () => {
    const s = failFinal();
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    run.rounds[0].attempts[0].failure = 'read_only_violation';
    fs.writeFileSync(file, JSON.stringify(run));
    assert.deepEqual(s.review(['--retry']).calls, ALL);
  });
  await t.test('when the commit changed, even with the same diff', () => {
    const s = failFinal();
    const earlier = path.join(s.home, 'runs', s.runId, s.run().rounds[0].attempts[0].dir, 'backend');
    const again = () => s.backend({ reuseFrom: [{ attempt: 1, dir: earlier }] });
    assert.deepEqual(again(), ['final:judge']);
    s.commit('export const div = (a, b) => a / b;\n', '--amend', '-m', 'reworded');
    const refused = s.review(['--retry']);
    assert.notEqual(refused.status, 0);
    assert.deepEqual(refused.calls, []);
    assert.deepEqual(again(), ALL);
  });
  await t.test('when the earlier attempt finished every stage or its artifacts are damaged', (t) => {
    const dir = makeTmp('code-stages-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'main'));
    const main = { doc: {}, inputKey: 'k', candidateIndex: 0, who: {} };
    const find = (run, result = { status: 'completed', finalMessage: 'x' }) => {
      fs.writeFileSync(path.join(dir, 'run.json'), typeof run === 'string' ? run : JSON.stringify(run));
      fs.writeFileSync(path.join(dir, 'main', 'result.json'), JSON.stringify(result));
      return findReusableStage([{ attempt: 1, dir }], 'main', 'k');
    };
    assert.equal(find({ stages: { main } })?.text, 'x', 'the worker died after main');
    assert.equal(find({ stages: { main, debate: { failed: true } }, finishedAt: 'now' })?.text, 'x');
    assert.equal(find({ stages: { main, debate: { doc: {} } }, finishedAt: 'now' }), null, 'no reviewer failed');
    assert.equal(find({ stages: { main, debate: { doc: {} }, final: { doc: {} } } }), null);
    assert.equal(find({ stages: { main: { ...main, failed: true } } }), null);
    assert.equal(find({ stages: { main: { ...main, inputKey: 'other' } } }), null);
    assert.equal(find({ stages: { main } }, { status: 'completed', finalMessage: 'x', readOnlyViolation: true }), null);
    assert.equal(find({ stages: { main } }, { status: 'failed', finalMessage: 'x' }), null);
    assert.equal(find('{"stages":'), null);
  });
});
