import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { git as gitc, commitAll } from './helpers/repo.mjs';
import {
  SCRATCH, HOME, common, plan, code,
  amendAll, makeRepo, addOrigin, cli, PLAN_BODY, SEAT, acceptedPlan,
  hookPayload, hook, startCodeRoundAndAttempt, cleanVerdict, reviewWithFixture,
} from './helpers/workflow.mjs';

// ---------- hooks: plan side ----------

test('hooks bypass: child, subagent, DEBATE=off, off file, invalid session', () => {
  const repo = makeRepo();
  const p = hookPayload('sess-h0', repo);
  assert.equal(hook('claude', 'Stop', p, { env: { DEBATE_CHILD: '1' } }).note, 'child session');
  assert.equal(hook('claude', 'Stop', p, { env: { DEBATE: 'off' } }).note, 'automation off');
  assert.equal(hook('claude', 'Stop', { ...p, agent_id: 'a1' }).note, 'subagent');
  assert.equal(hook('codex', 'Stop', { ...p, subagent: { id: 'x' } }).note, 'subagent');
  assert.match(hook('claude', 'Stop', { ...p, session_id: '../x' }).note, /session_id/);
  fs.writeFileSync(path.join(HOME, 'off'), '');
  assert.equal(hook('claude', 'Stop', p).note, 'automation off');
  fs.unlinkSync(path.join(HOME, 'off'));
});

test('every prompt gets the plan or the code reminder on both seats, and only the owner is told about its candidate', () => {
  const repo = makeRepo();
  const sid = 'sess-prompt-1';
  const remind = (seat, session, mode) => hook(seat, 'UserPromptSubmit', hookPayload(session, repo, { permission_mode: mode, prompt: 'x' })).output.hookSpecificOutput.additionalContext;
  for (const seat of ['claude', 'codex']) {
    assert.match(remind(seat, sid, 'plan'), new RegExp(`^debate-plan:.*${sid}`));
    assert.match(remind(seat, sid, 'default'), new RegExp(`^debate-code: before reporting implementation complete.*${sid}`));
  }
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]);
  assert.equal(begun.json.ok, true, begun.stdout);
  assert.match(remind('claude', sid, 'default'), new RegExp(`owns active candidate run ${begun.json.runId}`));
  for (const [seat, session] of [['claude', 'sess-prompt-other'], ['codex', sid]]) assert.doesNotMatch(remind(seat, session, 'default'), new RegExp(begun.json.runId));
  assert.equal(common.loadSession(HOME, 'codex', sid).generation, 3);
});

test('ExitPlanMode gate: deny without run, pass after finish, deny after a new prompt with re-stamp hint, pass after re-stamp, deny on change, third denial stays denied', () => {
  const sid = 'sess-exit-1';
  const repo = makeRepo();
  let planFile = path.join(SCRATCH, 'plan-exit.md');
  fs.writeFileSync(planFile, PLAN_BODY);
  const transcript = path.join(SCRATCH, 'transcript-exit.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: planFile } })}\n`);
  const payload = (extra = {}) => ({ session_id: sid, cwd: repo, transcript_path: transcript, permission_mode: 'plan', tool_name: 'ExitPlanMode', tool_input: {}, ...extra });
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'plan it' }));
  let r = hook('claude', 'PreToolUse', payload());
  assert.equal(r.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /no debate-plan run/);
  const runId = acceptedPlan({ sessionId: sid, sourcePath: planFile, origin: 'file' });
  common.updateSession(HOME, SEAT, sid, (s) => { s.planRuns.push(runId); return s; });
  r = hook('claude', 'PreToolUse', payload());
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /finish it first/);
  planFile = path.join(SCRATCH, 'plan-exit-relocated.md');
  plan.finishPlan(HOME, runId, { body: PLAN_BODY, sourcePath: planFile });
  assert.equal(common.loadRun(HOME, runId).plan.sourcePath, planFile);
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: planFile } })}\n`);
  assert.equal(hook('claude', 'PreToolUse', payload()).output, null);
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'unrelated' }));
  r = hook('claude', 'PreToolUse', payload());
  assert.equal(r.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /generation/);
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, new RegExp(`finish --run`));
  assert.equal(cli('plan', ['finish', '--run', runId]).json.restamp, true);
  assert.equal(hook('claude', 'PreToolUse', payload()).output, null);
  fs.appendFileSync(planFile, '\nlate edit\n');
  r = hook('claude', 'PreToolUse', payload());
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /differs from the finished receipt/);
  const third = hook('claude', 'PreToolUse', payload());
  assert.equal(third.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(third.output.hookSpecificOutput.permissionDecisionReason, /DEBATE=off/);
  // a transcript naming a different plan file denies
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: path.join(SCRATCH, 'other-plan.md') } })}\n`);
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'again' }));
  assert.match(hook('claude', 'PreToolUse', payload()).output.hookSpecificOutput.permissionDecisionReason, /current plan file/);
});

test('a blocked Codex plan Stop and a denied push are recorded and summarized as plan and code gates', () => {
  const sid = 'sess-gate-kinds';
  const repo = makeRepo();
  hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'plan', prompt: 'p' }));
  const blocked = hook('codex', 'Stop', { ...hookPayload(sid, repo, { permission_mode: 'plan', stop_hook_active: false }), last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` });
  assert.equal(blocked.output.decision, 'block');
  const denied = hook('codex', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'git push origin main'] } }));
  assert.equal(denied.output.hookSpecificOutput.permissionDecision, 'deny');
  const rows = common.readStats(HOME).filter(r => r.type === 'gate' && r.sessionId === sid);
  assert.deepEqual(rows.map(({ kind, event, decision, note }) => ({ kind, event, decision, note })), [
    { kind: 'plan', event: 'Stop', decision: 'block', note: 'blocked' },
    { kind: 'code', event: 'PreToolUse', decision: 'deny', note: 'denied' },
  ]);
  assert.deepEqual(common.computeStats(rows).gates, { total: 2, byKind: { plan: 1, code: 1 }, byEvent: { Stop: 1, PreToolUse: 1 }, byNote: { blocked: 1, denied: 1 } });
});

test('Codex Stop plan gate: no proposed_plan passes, missing block blocks once, valid finished block passes, code route otherwise', () => {
  const sid = 'sess-codex-plan';
  const repo = makeRepo();
  hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'plan', prompt: 'p' }));
  const base = hookPayload(sid, repo, { permission_mode: 'plan', stop_hook_active: false });
  assert.equal(hook('codex', 'Stop', { ...base, last_assistant_message: 'just research, no plan' }).output, null);
  let r = hook('codex', 'Stop', { ...base, last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` });
  assert.equal(r.output.decision, 'block');
  assert.match(r.output.reason, /review block/);
  assert.equal(hook('codex', 'Stop', { ...base, stop_hook_active: true, last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` }).output, null);
  const twice = `<proposed_plan>\na\n</proposed_plan>\n<proposed_plan>\nb\n</proposed_plan>`;
  assert.match(hook('codex', 'Stop', { ...base, last_assistant_message: twice }).output.reason, /exactly one proposed_plan/);
  const runId = acceptedPlan({ seat: 'codex', sessionId: sid, cwd: repo });
  const finished = cli('plan', ['finish', '--run', runId, '--plan', '-'], { input: PLAN_BODY }).json;
  const message = `Here is the plan.\n<proposed_plan>\n${finished.finishedBody}\n</proposed_plan>\n`;
  assert.equal(hook('codex', 'Stop', { ...base, last_assistant_message: message }).output, null);
  assert.match(hook('codex', 'Stop', { ...base, last_assistant_message: message.replace('Step 1', 'Step X') }).output.reason, /differs/);
  // Claude plan-mode Stop is not a gate; non-plan Stop routes to code
  assert.match(hook('claude', 'Stop', hookPayload(sid, repo, { permission_mode: 'plan' })).note, /ExitPlanMode/);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { permission_mode: 'default' })).note, 'no unfinished review of this session');
});

test('OpenCode idle plan gate: a finished tagged plan passes, and a changed one blocks', () => {
  const sid = 'ses_plan_gate';
  const repo = makeRepo();
  const base = { sessionID: sid, directory: repo, agent: 'plan' };
  assert.match(hook('opencode', 'session.prompt', base).output.context, /debate-plan: .*Seat: opencode\. Session ID: ses_plan_gate/);
  const runId = acceptedPlan({ seat: 'opencode', sessionId: sid, cwd: repo });
  const finished = cli('plan', ['finish', '--run', runId, '--plan', '-'], { input: PLAN_BODY }).json;
  const lastMessage = `<proposed_plan>\n${finished.finishedBody}\n</proposed_plan>`;
  const passed = hook('opencode', 'session.idle', { ...base, lastMessage });
  assert.equal(passed.output, null);
  assert.match(passed.note, /receipt ok/);
  const changed = hook('opencode', 'session.idle', { ...base, lastMessage: lastMessage.replace('Step 1', 'Step X') }).output;
  assert.equal(changed.block, true);
  assert.match(changed.reason, /differs/);
  assert.equal(hook('opencode', 'session.idle', { ...base, stopHookActive: true, lastMessage: lastMessage.replace('Step 1', 'Step X') }).output, null);
});

// ---------- hooks: code side ----------

test('code Stop passes changes that no candidate of this session covers', () => {
  const repo = makeRepo();
  const pass = (session, cwd = repo) => { const r = hook('claude', 'Stop', hookPayload(session, cwd)); assert.equal(r.output, null, r.note); return r.note; };
  hook('claude', 'SessionStart', hookPayload('reader', repo));
  assert.equal(pass('reader'), 'no unfinished review of this session');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x');
  fs.appendFileSync(path.join(repo, 'app.py'), '# edit\n');
  pass('reader');
  commitAll(repo, 'feat: not reviewed');
  pass('reader');
  // another session's unfinished review is not this session's business, in the same seat or another
  const { runId } = cli('code', ['begin', '--seat', 'claude', '--session', 'owner', '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'owned.txt'), 'x');
  for (const status of ['running', 'awaiting_verdict', 'continue', 'stopped']) {
    common.updateRun(HOME, runId, r => { r.status = status; return r; });
    pass('reader');
    assert.equal(hook('codex', 'Stop', hookPayload('owner', repo)).output, null);
    assert.equal(hook('claude', 'Stop', hookPayload('owner', repo)).output.decision, 'block', status);
  }
  assert.equal(pass('reader', SCRATCH), 'outside automatic scope');
});

for (const seat of ['claude', 'codex']) {
  test(`${seat} Stop finds its candidate and native alias across linked worktrees and on an unborn branch`, () => {
    const repo = makeRepo(), linked = path.join(SCRATCH, `owner-linked-${seat}`);
    const sid = 'owning-session', native = 'native-session';
    gitc(repo, 'worktree', 'add', '-q', '--detach', linked);
    const { runId } = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', linked]).json;
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same originating session']).status, 0);
    common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; return r; });
    const stop = (session, cwd) => hook(seat, 'Stop', hookPayload(session, cwd));
    for (const owner of [sid, native]) {
      const result = stop(owner, repo);
      assert.equal(result.note, 'blocked: verdict required');
      assert.ok(result.output.reason.includes(runId));
      assert.ok(result.output.reason.includes(linked));
      assert.match(result.output.reason, /this session/);
    }
    assert.equal(stop('another-reader', repo).output, null);
    const defer = cwd => cli('code', ['defer', '--seat', seat, '--session', native, '--cwd', cwd, '--reason', 'question checkpoint']);
    const elsewhere = defer(repo);
    assert.equal(elsewhere.status, 2);
    assert.match(elsewhere.stdout + elsewhere.stderr, /pass the worktree that Stop named as --cwd/);
    assert.equal(defer(linked).status, 0);
    assert.equal(stop(native, repo).note, 'deferral consumed');
    gitc(linked, 'switch', '--orphan', 'empty');
    assert.equal(stop(native, linked).note, 'blocked: verdict required');
    for (const owner of [sid, native]) assert.match(hook(seat, 'UserPromptSubmit', hookPayload(owner, linked)).output.hookSpecificOutput.additionalContext, new RegExp(`owns active candidate run ${runId}`));
  });
}

test('claude Stop pauses for a matching running background review task while keeping verdict and finish obligations', () => {
  const repo = makeRepo();
  const sid = 'sess-bg-review';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const { runId } = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'bg.txt'), 'review me\n');
  commitAll(repo, 'feat: background review');
  const reviewCmd = `node ${JSON.stringify(common.CLI)} code review --run ${JSON.stringify(runId)} --timeout 30m`;
  const bgTask = (over = {}) => ({ id: 'task-1', type: 'shell', status: 'running', description: 'Run code review', command: reviewCmd, ...over });
  const stopWith = (tasks, seat = 'claude') => hook(seat, 'Stop', hookPayload(sid, repo, { background_tasks: tasks }));

  // Preflight startup race: run is still 'new' while Claude's background task is already running.
  let res = stopWith([bgTask()]);
  assert.equal(res.output, null);
  assert.equal(res.note, 'background review task starting');
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --plan-run none` })]).note, 'background review task starting');
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).output?.decision, 'block');

  // Running attempt with atomic pid: matching Claude background task passes cleanly.
  const pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  code.startCodeRound(HOME, runId, pre);
  const started = code.startCodeAttempt(HOME, runId, { pid: process.pid });
  assert.equal(started.rounds[0].attempts[0].pid, process.pid);

  res = stopWith([bgTask()]);
  assert.equal(res.output, null);
  assert.equal(res.note, 'background review task running');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active?.runId, runId);

  // Also accepts cd <repo> && ..., matching DEBATE_HOME=..., a symlinked CLI path, and a linked worktree without baseline.
  assert.equal(stopWith([bgTask({ command: `cd ${JSON.stringify(repo)} && DEBATE_HOME=${JSON.stringify(HOME)} ${reviewCmd}` })]).output, null);
  const symDir = fs.mkdtempSync(path.join(SCRATCH, 'cli-link-'));
  const symCli = path.join(symDir, 'debate.mjs');
  fs.symlinkSync(common.CLI, symCli);
  assert.equal(stopWith([bgTask({ command: `node ${JSON.stringify(symCli)} code review --run=${runId}` })]).output, null);
  const linked = path.join(SCRATCH, 'bg-linked-wt');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked-bg', linked, 'HEAD^');
  const linkedStop = hook('claude', 'Stop', hookPayload(sid, linked, { background_tasks: [bgTask()] }));
  assert.equal(linkedStop.output, null);
  assert.equal(linkedStop.note, 'background review task running');
  const linkedBlocked = hook('claude', 'Stop', hookPayload(sid, linked, { background_tasks: [] }));
  assert.equal(linkedBlocked.output?.decision, 'block');
  assert.equal(linkedBlocked.note, 'blocked: review running');

  // Rejects non-matching, completed, detached, fake CLI, mismatched DEBATE_HOME, chained or substituted tasks.
  const fakeCli = path.join(symDir, 'fake-debate.mjs');
  fs.writeFileSync(fakeCli, 'process.exit(0);\n');
  for (const bad of [
    [],
    [bgTask({ type: 'subagent' })],
    [bgTask({ status: 'completed' })],
    [bgTask({ command: 'sleep 30' })],
    [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run 00000000-0000-4000-8000-000000000000` })],
    [bgTask({ command: `${reviewCmd} --detach` })],
    [bgTask({ command: `${reviewCmd} --help` })],
    [bgTask({ command: `DEBATE_HOME=/tmp/other-debate-home ${reviewCmd}` })],
    [bgTask({ command: `node ${JSON.stringify(fakeCli)} code review --run ${runId}` })],
    [bgTask({ command: `node scripts/debate.mjs code review --run ${runId}` })],
    [bgTask({ command: `sleep 60 && ${reviewCmd}` })],
    [bgTask({ command: `${reviewCmd}; echo done` })],
    [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run $(echo ${runId})` })],
  ]) {
    const blocked = stopWith(bad);
    assert.equal(blocked.output?.decision, 'block', JSON.stringify(bad));
    assert.equal(blocked.note, 'blocked: review running');
  }

  // Codex ignores background_tasks (Codex uses detached workers without host task wakeups).
  const codexRepo = makeRepo();
  hook('codex', 'SessionStart', hookPayload(sid, codexRepo));
  const codexRun = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', codexRepo]).json.runId;
  fs.writeFileSync(path.join(codexRepo, 'bg.txt'), 'review me\n');
  commitAll(codexRepo, 'feat: codex review');
  startCodeRoundAndAttempt(codexRun);
  common.updateRun(HOME, codexRun, r => { r.rounds[0].attempts[0].pid = process.pid; return r; });
  const codexStop = hook('codex', 'Stop', hookPayload(sid, codexRepo, {
    background_tasks: [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run ${codexRun}` })],
  }));
  assert.equal(codexStop.output?.decision, 'block');
  assert.equal(codexStop.note, 'blocked: review running');

  // Dead worker PID still blocks for reaping even if background_tasks still lists it.
  common.updateRun(HOME, runId, r => { r.rounds[0].attempts[0].pid = 99999999; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: review worker needs reaping');

  // review_failed passes only for --retry; needsUserDecision passes only for code resume.
  common.updateRun(HOME, runId, r => { r.status = 'review_failed'; r.rounds[0].attempts[0].status = 'failed'; return r; });
  assert.equal(stopWith([bgTask()]).output?.decision, 'block');
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).note, 'background review retry starting');

  common.updateRun(HOME, runId, r => { r.status = 'stopped'; r.stopReason = 'reviewer_failed'; r.retryUsed = true; return r; });
  const resumeCmd = `node ${JSON.stringify(common.CLI)} code resume --run ${runId} --seat claude --session ${sid} --reason "user authorized: retry"`;
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).output?.decision, 'block');
  assert.equal(stopWith([bgTask({ command: resumeCmd })]).note, 'background review resume starting');

  // Once the review completes (awaiting_verdict) or awaits finish (stopped without reviewer failure), Stop always blocks.
  common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; r.stopReason = null; r.rounds[0].attempts[0].status = 'completed'; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: verdict required');

  // Main Claude sessions launched with --agent carry agent_type without agent_id and must still enforce Stop.
  const customAgentStop = hook('claude', 'Stop', hookPayload(sid, repo, { agent_type: 'reviewer', background_tasks: [] }));
  assert.equal(customAgentStop.output?.decision, 'block');
  assert.equal(customAgentStop.note, 'blocked: verdict required');

  common.updateRun(HOME, runId, r => { r.status = 'stopped'; r.stopReason = 'no_changes'; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: finish required');
});

test('an unfinished review blocks its owner in every state with the step that state needs, also when HEAD already has a receipt', () => {
  const repo = makeRepo(), sid = 'owner-order';
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'owner.txt'), 'candidate');
  commitAll(repo, 'candidate');
  startCodeRoundAndAttempt(runId);
  common.updateLedger(HOME, common.repoIdentity(repo), l => { l.receipts.push({ commitSha: common.headSha(repo), outcome: 'passed' }); return l; });
  for (const [status, attempt, note, wanted, unwanted, extra] of [
    ['running', 'running', 'review running', /review attempt running in the background.*do not .*defer/s, /begin/],
    ['running', 'running', 'review worker needs reaping', null, null, { pid: 2147483000 }],
    ['awaiting_verdict', 'completed', 'verdict required', /awaiting a verdict/],
    ['continue', 'completed', 'next review round required'],
    ['stopped', 'completed', 'finish required'],
    ['stopped', 'failed', 'reviewer recovery required', /user decision/, /Run finish|--retry|begin/, { stopReason: 'reviewer_failed', retryUsed: true }],
    ['review_failed', 'failed', 'reviewer recovery required', /--retry/],
    ['finished', 'completed', 'unresolved candidate outcome', null, null, { outcome: 'exhausted_with_blockers' }],
  ]) {
    const { pid = process.pid, ...fields } = extra ?? {};
    common.updateRun(HOME, runId, r => {
      Object.assign(r, { status, stopReason: null, retryUsed: false, outcome: null }, fields);
      Object.assign(r.rounds[0].attempts[0], { status: attempt, pid });
      return r;
    });
    const label = `${status}, attempt ${attempt}, ${JSON.stringify(extra)}`;
    const stop = hook('claude', 'Stop', hookPayload(sid, repo));
    assert.equal(stop.output?.decision, 'block', label);
    assert.equal(stop.note, `blocked: ${note}`, label);
    if (wanted) assert.match(stop.output.reason, wanted, label);
    if (unwanted) assert.doesNotMatch(stop.output.reason, unwanted, label);
    assert.doesNotMatch(stop.output.reason, /code begin|git add -A/, label);
    assert.ok(stop.output.reason.includes(runId) && stop.output.reason.includes(`Worktree: ${repo}.`), label);
  }
});

test('a candidate without changes does not block; its edits and its commit do, also as the first commit of a repository', () => {
  const unborn = path.join(SCRATCH, 'unborn-stop');
  fs.mkdirSync(unborn);
  gitc(unborn, 'init', '-q', '-b', 'main');
  gitc(unborn, 'config', 'user.email', 'test@example.com');
  gitc(unborn, 'config', 'user.name', 'Test');
  for (const repo of [makeRepo(), fs.realpathSync(unborn)]) {
    const sid = 'owner-new';
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
    const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
    assert.equal(stop().note, 'candidate has no changes yet');
    assert.equal(stop().output, null);
    fs.writeFileSync(path.join(repo, 'owner.txt'), 'candidate');
    assert.match(stop().output.reason, /awaiting its candidate commit/);
    commitAll(repo, 'candidate');
    assert.match(stop().output.reason, new RegExp(`needs review.*review --run ${runId}`));
  }
});

test('a leftover entry of a deleted nested worktree does not make Stop check the same candidate twice', () => {
  const repo = makeRepo(), sid = 'owner-nested', nested = path.join(repo, 'nested');
  gitc(repo, 'worktree', 'add', '-q', '--detach', nested);
  fs.rmSync(path.join(nested, '.git'));
  cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  assert.equal(cli('code', ['defer', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'question checkpoint']).status, 0);
  const deferred = hook('claude', 'Stop', hookPayload(sid, repo));
  assert.deepEqual([deferred.note, deferred.output], ['deferral consumed', null]);
});

test('Stop finds a candidate in a submodule, which Git does not list under its own path', () => {
  const repo = makeRepo(), sid = 'owner-submodule';
  gitc(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', makeRepo(), 'lib');
  const lib = path.join(repo, 'lib');
  assert.equal(cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', lib]).json.ok, true);
  fs.appendFileSync(path.join(lib, 'app.py'), '# edit\n');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, lib)).output?.decision, 'block');
});

test('explicit native binding on every seat preserves workflow IDs, audits once and closes with the candidate', () => {
  for (const seat of ['claude', 'codex', 'opencode', 'cursor']) {
    const repo = makeRepo(), sid = 'manual-token', native = 'native-session';
    const begun = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json;
    if (['opencode', 'cursor'].includes(seat)) assert.match(begun.sessionBinding, /first denied commit/);
    const identity = common.repoIdentity(repo), ledger = () => common.loadLedger(HOME, identity.repoKey);
    const before = common.loadRun(HOME, begun.runId);
    const args = ['bind-session', '--run', begun.runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'both IDs identify this originating session'];
    assert.equal(cli('code', args).json.idempotent, false);
    assert.equal(cli('code', args).json.idempotent, true);
    assert.deepEqual(common.loadRun(HOME, begun.runId), before);
    assert.equal(ledger().active.sessionId, sid);
    assert.equal(ledger().active.hookSessionId, native);
    assert.ok(common.ownsCandidate(ledger().active, common.sessionKey(seat, native)));
    assert.ok(common.ownsCandidate(ledger().active, common.sessionKey(seat, sid)));
    assert.equal(common.ownsCandidate(ledger().active, common.sessionKey(seat === 'claude' ? 'codex' : 'claude', native)), false);
    assert.equal(ledger().audit.filter(e => e.type === 'candidate_session_bound').length, 1);
    assert.ok(common.readStats(HOME).some(e => e.type === 'candidate_session_bound' && e.runId === begun.runId));
    // The refusals do not depend on the seat, so one seat is enough.
    if (seat === 'claude') for (const [flag, value] of [['--hook-session', 'different-native'], ['--hook-session', '../bad'], ['--session', native], ['--seat', 'codex'], ['--reason', ' '], ['--cwd', makeRepo()]]) {
      const changed = [...args]; const index = changed.indexOf(flag);
      if (index < 0) changed.push(flag, value); else changed[index + 1] = value;
      assert.equal(cli('code', changed).status, 2, flag);
    }
    assert.equal(cli('code', ['waive', '--run', begun.runId, '--reason', 'user approved: abandon unchanged test candidate']).status, 0);
    assert.equal(ledger().active, null);
    assert.equal(cli('code', args).status, 2);
  }
});

test('existing token runs begun outside scope can bind after enabling scope and preserve aliases through review updates', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(undefined, { enrolled: false }), sid = 'pre-scope-token', native = 'now-native';
    common.changeRepositoryScope(repo, false, HOME);
    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    fs.writeFileSync(path.join(repo, 'migration.txt'), 'review me'); commitAll(repo, 'migration');
    common.changeRepositoryScope(repo, true, HOME);
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same original session after enabling scope']).status, 0);
    const reviewed = reviewWithFixture(runId, 'backend-clean.json');
    assert.equal(reviewed.json.runStatus, 'awaiting_verdict', reviewed.stdout);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.hookSessionId, native);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).note, 'blocked: verdict required');
    cleanVerdict(runId);
    assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'passed');
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active, null);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).output, null);
  }
});

test('bound workflow-token deferrals use the native prompt generation and expire on its next prompt', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(), sid = 'defer-token', native = 'defer-native';
    hook(seat, 'SessionStart', hookPayload(native, repo));
    hook(seat, 'UserPromptSubmit', hookPayload(native, repo));
    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same originating session']).status, 0);
    fs.writeFileSync(path.join(repo, 'work.txt'), 'unfinished own work');
    const defer = session => cli('code', ['defer', '--seat', seat, '--session', session, '--cwd', repo, '--reason', 'question checkpoint']);
    const d = defer(sid).json.deferral;
    assert.equal(d.sessionId, native);
    assert.equal(d.workflowSessionId, sid);
    assert.equal(d.generation, common.loadSession(HOME, seat, native).generation);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo, { stop_hook_active: true })).note, 'deferral consumed');
    defer(sid);
    hook(seat, 'UserPromptSubmit', hookPayload(native, repo));
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).output.decision, 'block');
    assert.equal(defer(native).status, 0);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).note, 'deferral consumed');
  }
});

test('deferral sequence: refused without an unfinished review, then block, defer, stop_hook_active consumes, next prompt blocks again', () => {
  const repo = makeRepo();
  const sid = 'sess-defer';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'do it' }));
  fs.writeFileSync(path.join(repo, 'new.txt'), 'work');
  const defer = () => cli('code', ['defer', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'need an answer']);
  const refused = defer();
  assert.equal(refused.status, 2);
  assert.match(refused.stdout + refused.stderr, /no unfinished review in /);
  cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  const d = defer();
  assert.equal(d.json.ok, true, d.stdout);
  const consumed = hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true }));
  assert.equal(consumed.output, null);
  assert.equal(consumed.note, 'deferral consumed');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true })).note, 'stop_hook_active: already blocked this turn');
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'answer' }));
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  // a stale deferral from an older generation is never consumed
  assert.equal(defer().json.ok, true);
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'next' }));
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
});

test('debate.gitGate=false lets Git commands through while reviews stay on; invalid values keep the gate', () => {
  const repo = makeRepo();
  const sid = 'sess-gitgate-off';
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(cli('scope', ['git-gate', 'disable', '--cwd', repo, '--json']).status, 0);
  assert.equal(gitc(repo, 'config', '--local', 'debate.gitGate'), 'false');
  for (const bad of [['git-gate'], ['git-gate', 'status'], ['git-gate', 'off']]) assert.equal(cli('scope', [...bad, '--cwd', repo]).status, 2, bad.join(' '));
  const scope = common.repositoryScope(repo, { home: HOME });
  assert.equal(scope.effective, true);
  assert.equal(scope.gitGate, false);
  assert.equal(cli('scope', ['status', '--cwd', repo, '--json']).json.gitGate, false);
  assert.match(common.scopeWarning(repo, HOME)[0] ?? '', /guards are inactive/);
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  assert.equal(cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.ok, true);
  const midRun = cli('scope', ['git-gate', 'disable', '--cwd', repo, '--json']);
  assert.equal(midRun.status, 0, midRun.stdout + midRun.stderr);
  fs.writeFileSync(path.join(repo, 'feature.py'), 'x = 1\n');
  gitc(repo, 'add', '-A');
  gitc(repo, 'commit', '-q', '-m', 'feat: x');
  for (const command of ['git commit -m "feat: y"', 'git commit --no-verify -m "test: red"', 'git push origin main', 'git push -u origin feat/x']) assert.equal(decide(command).decision, 'pass', command);
  for (const command of ['(git push origin main)', 'git push "unterminated', 'sudo git push origin main']) assert.equal(decide(command).decision, 'deny', command);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  gitc(repo, 'config', '--local', 'debate.gitGate', 'invalid');
  const invalid = common.repositoryScope(repo, { home: HOME });
  assert.equal(invalid.gitGate, true);
  assert.equal(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0], /debate\.gitGate/);
  assert.match(decide('git commit -m "feat: y"').reason, /already has candidate/);
  // the switch works with an active candidate (unlike scope disable) and restores the gate
  assert.equal(cli('scope', ['git-gate', 'enable', '--cwd', repo, '--json']).json.gitGate, true);
  assert.equal(common.repositoryScope(repo, { home: HOME }).enabled, true);
});

test('git gate: silent without candidate, first commit allowed, second denied, amend allowed, composed cd/-C, unsupported forms, harmless commands, competing session and separate worktree', () => {
  const repo = makeRepo();
  const other = makeRepo();
  const sid = 'sess-gate';
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(decide('git commit -m "feat: x"').decision, 'pass');
  assert.equal(decide('git commit --amend --no-edit').decision, 'pass');
  assert.equal(decide('git push origin main').decision, 'deny');
  const commitForms = ['git commit -m "$(cat <<\'EOF\'\nfeat: x\nEOF\n)"', '(cd . && git commit -m "feat: x")', 'git commit -m "feat: $(date +%F)"', 'git commit -m "feat: retry push on 429 $(date +%F)"'];
  const optedOut = makeRepo();
  gitc(optedOut, 'config', 'debate.enabled', 'false');
  const unenrolled = makeRepo(undefined, { enrolled: false });
  for (const cwd of [repo, optedOut, unenrolled, SCRATCH]) {
    for (const command of commitForms) assert.equal(decide(command, cwd).decision, 'pass', command);
    for (const command of ['(git push origin main)', 'echo $(git push origin main)', 'echo "$(git push origin main)"', 'git push "unterminated']) assert.equal(decide(command, cwd).decision, 'deny', command);
    for (const command of ['git commit -m x && git push', '(git push origin main)']) {
      const denied = decide(command, cwd);
      assert.equal(denied.decision, 'deny');
      assert.match(denied.reason, /plain literal Git push/);
      assert.match(denied.reason, /when guards are active/i);
    }
    assert.equal(decide('echo "github pushed $(date)"', cwd).decision, 'pass');
  }
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true);
  assert.equal(decide('git commit -m "feat: x"').decision, 'pass');
  for (const command of commitForms) assert.equal(decide(command).decision, 'deny', command);
  assert.equal(decide('echo "github pushed $(date)"').decision, 'pass');
  for (const flag of ['--no-verify', '-n']) assert.match(decide(`git commit ${flag} -m x`).reason, /bypasses project checks/);
  for (const form of ['(git push origin main)', 'echo $(git push origin main)', 'echo "$(git push origin main)"', '(git commit -m x)', 'echo $(git commit -m x)', 'git push "unterminated']) assert.equal(decide(form).decision, 'deny', form);
  assert.match(decide('git commit --amend --no-edit').reason, /must never be amended/);
  assert.equal(cli('code', ['begin', '--seat', 'codex', '--session', 'sess-other', '--cwd', repo]).json.status, 'candidate_busy');
  assert.equal(cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.status, 'candidate_busy');
  fs.writeFileSync(path.join(repo, 'feature.py'), 'x = 1\n');
  gitc(repo, 'add', '-A');
  gitc(repo, 'commit', '-q', '-m', 'feat: x');
  assert.match(decide('git commit -m "feat: y"').reason, /already has candidate/);
  assert.equal(decide('git commit --amend --no-edit').decision, 'pass');
  assert.equal(decide(`cd ${repo} && git commit --amend --no-edit`, SCRATCH).decision, 'pass');
  assert.equal(decide(`git -C ${path.basename(repo)} commit --amend --no-edit`, SCRATCH).decision, 'pass');
  assert.equal(decide(`cd ${path.dirname(repo)} && git -C ${path.basename(repo)} commit --amend --no-edit`, '/').decision, 'pass');
  assert.match(decide('git commit --amend -m "$(cat msg)"').reason, /unsupported commit form/);
  assert.match(decide('echo msg | git commit --amend -F -').reason, /pipeline/);
  assert.match(decide('GIT_DIR=/tmp/x git commit --amend --no-edit').reason, /GIT_\*/);
  assert.match(decide('git --git-dir=/tmp/x commit --amend --no-edit').reason, /--git-dir/);
  assert.match(decide('sudo git commit --amend --no-edit').reason, /wrapper/);
  for (const wrapped of [`bash -c 'git commit --amend --no-edit'`, `sh -lc "git push origin main"`, `env bash -c 'git push origin main'`, `eval "git commit --amend --no-edit"`, `sudo sh -c 'cd /tmp && git push'`]) assert.match(decide(wrapped).reason ?? '', /wrapper/, wrapped);
  assert.equal(decide(`timeout 5 grep "git push" README.md`).decision, 'pass');
  for (const flag of ['--no-verify', '-n']) assert.equal(decide(`git commit --amend ${flag} --no-edit`).decision, 'deny');
  for (const flag of ['-c core.hooksPath=/tmp', '--config-env=core.hooksPath=HOOKS', '--namespace=other', '--exec-path=/tmp']) assert.equal(decide(`git ${flag} commit --amend --no-edit`).decision, 'deny');
  assert.match(decide('git commit --amend --no-edit && git commit -m "b"').reason, /only one Git commit/);
  assert.match(decide('git commit --amend --no-edit; git push origin main').reason, /only Git mutation/);
  assert.equal(decide('echo git commit').decision, 'pass');
  assert.equal(decide('git log --grep=commit').decision, 'pass');
  assert.equal(decide('git status && ls').decision, 'pass');
  assert.equal(decide('git commit -m "feat: elsewhere"', other).decision, 'pass');
  assert.equal(decide(`cd - && git commit -m x`).decision, 'deny');
  // hook wrapper output shape (Claude and Codex argv form)
  const claudeDeny = hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: again"' } }));
  assert.equal(claudeDeny.output.hookSpecificOutput.permissionDecision, 'deny');
  const codexDeny = hook('codex', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'git commit -m "feat: again"'] } }));
  assert.equal(codexDeny.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Read', tool_input: {} })).output, null);
  // ordinary commit without begin: passes the gate and Stop, and explicit adoption enables review
  const sid3 = 'sess-adopt';
  hook('claude', 'SessionStart', hookPayload(sid3, other));
  fs.writeFileSync(path.join(other, 'b.txt'), 'b');
  gitc(other, 'add', '-A');
  gitc(other, 'commit', '-q', '-m', 'feat: b');
  assert.equal(hook('claude', 'Stop', hookPayload(sid3, other)).output, null);
  const noEvidence = cli('code', ['begin', '--seat', 'claude', '--session', sid3, '--cwd', other, '--adopt']).json;
  assert.equal(noEvidence.status, 'missing_evidence');
  const adopted = cli('code', ['begin', '--seat', 'claude', '--session', sid3, '--cwd', other, '--adopt', '--base', gitc(other, 'rev-parse', 'HEAD~1'), '--reason', 'committed locally this session, never pushed']).json;
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.adopted, true);
  assert.equal(common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === adopted.runId).adopted, true);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'candidate_adopted' && r.runId === adopted.runId));
  const run = common.loadRun(HOME, adopted.runId);
  const pre = code.codePreflight(HOME, run, { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
});

test('git gate heredocs: prose bodies with apostrophes and push: pass in both seats, a heredoc commit message is one commit mutation, a body fed to a shell is still parsed', () => {
  const repo = makeRepo();
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  const python = "python3 - <<'PY'\nimport yaml\nprint(\"don't\")\nworkflow = '''on:\n  push:\n    branches: [main]\n'''\nPY\n";
  const verdict = "node debate-plan.mjs verdict --run x --round 1 --plan - <<'EOF'\n# Plan\nDon't git push origin main until the review passes.\nEOF\n";
  for (const cwd of [repo, SCRATCH]) for (const command of [python, verdict]) assert.equal(decide(command, cwd).decision, 'pass', command);
  assert.equal(hook('claude', 'PreToolUse', hookPayload('sess-heredoc', repo, { tool_name: 'Bash', tool_input: { command: python } })).output, null);
  assert.equal(hook('codex', 'PreToolUse', hookPayload('sess-heredoc', repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', verdict], workdir: repo } })).output, null);
  const commit = 'git commit -m "$(cat <<\'EOF\'\nfeat: heredoc message\n\nIt doesn\'t mention a push; well, it does now.\nEOF\n)"';
  const analysis = common.analyzeCommand(commit);
  assert.equal(analysis.error, null);
  assert.deepEqual(analysis.mutations.map(m => m.kind), ['commit']);
  assert.equal(decide(commit).decision, 'pass');
  assert.equal(common.analyzeCommand("cat <<EOF\nno terminator, with push and don't\n").error, null);
  assert.equal(common.analyzeCommand("cat <<-EOF\n\tbody's\n\tEOF\necho done").error, null);
  assert.equal(common.analyzeCommand('cat <<< "here string" && git status').mutations.length, 0);
  for (const command of ["bash <<'EOF'\ngit push origin main\nEOF\n", 'sh <<-EOF\n\tgit push origin main\n\tEOF\n', "sudo bash -s <<EOF\ngit push origin main\nEOF\n"]) assert.equal(decide(command).decision, 'deny', command);
});

test('adoption: root commits, merge refusal, multi-commit ancestor range, known publication', () => {
  const repo = makeRepo();
  const first = gitc(repo, 'rev-parse', 'HEAD');
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'evidence' }).baseSha, common.emptyTreeSha(repo));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: a');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: b');
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'e' }).commitsInRange, 1);
  const range = code.adoptionCheck(repo, { baseArg: first, reason: 'e' });
  assert.equal(range.ok, false);
  assert.match(range.reason, /squash.*before begin/);
  const rejected = cli('code', ['begin', '--seat', 'claude', '--session', 'range-adopt', '--cwd', repo, '--adopt', '--base', first, '--reason', 'observed local commits']).json;
  assert.equal(rejected.status, 'unsupported_state');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey)?.active ?? null, null);
  gitc(repo, 'reset', '--soft', first);
  commitAll(repo, 'feat: squashed');
  const adopted = cli('code', ['begin', '--seat', 'claude', '--session', 'range-adopt', '--cwd', repo, '--adopt', '--base', first, '--reason', 'observed local commits']).json;
  assert.equal(adopted.ok, true);
  fs.appendFileSync(path.join(repo, 'a.txt'), ' fixed');
  assert.equal(common.gitGateDecision({ command: 'git commit --amend --no-edit', cwd: repo, home: HOME }).decision, 'pass');
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, adopted.runId), { skipLanes: true }).ok, true);
  assert.equal(cli('code', ['waive', '--run', adopted.runId, '--reason', 'user approved: test waiver']).json.outcome, 'waived');
  assert.equal(code.adoptionCheck(repo, { baseArg: 'HEAD', reason: 'e' }).status, 'parent_mismatch');
  gitc(repo, 'checkout', '-q', '-b', 'side', first);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: c');
  gitc(repo, 'checkout', '-q', 'main');
  gitc(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'e' }).status, 'parent_mismatch');
  assert.equal(code.adoptionCheck(repo, { baseArg: first, reason: 'e' }).status, 'unsupported_state');
  // publication: a commit reachable from a remote-tracking ref is refused (linear history)
  const linear = makeRepo();
  const root = gitc(linear, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(linear, 'a.txt'), 'a'); gitc(linear, 'add', '-A'); gitc(linear, 'commit', '-q', '-m', 'feat: a');
  addOrigin(linear, 'bare-pub.git');
  gitc(linear, 'push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(linear, 'd.txt'), 'd'); gitc(linear, 'add', '-A'); gitc(linear, 'commit', '-q', '-m', 'feat: d');
  assert.equal(code.adoptionCheck(linear, { baseArg: null, reason: 'e' }).ok, true);
  assert.equal(code.adoptionCheck(linear, { baseArg: root, reason: 'e' }).status, 'unsupported_state');
  gitc(linear, 'push', '-q', 'origin', 'main');
  assert.equal(code.adoptionCheck(linear, { baseArg: null, reason: 'e' }).status, 'published');
});
