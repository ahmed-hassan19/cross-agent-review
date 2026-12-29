import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git } from './helpers/repo.mjs';
import { writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import {
  SCRATCH, XDG, HOME, CODEX_LOG, common, native, NATIVE_ON,
  ok, refused, fence, submit, answer, waitDoc, makeRepo,
  planReview, startPlan, beginPlan, codeDocs, beginCode, answerAll, handleHook,
} from './helpers/native.mjs';

test('the printed submit command takes the answer from a file and survives any shell', () => {
  const model = 'opus[1m]';
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, lead: { cli: 'claude', model } });
  const { runId } = beginPlan(makeRepo('submit-command'));
  const { nativeRequests, nativeNext } = waitDoc('plan', runId), folders = new Set();
  assert.match(nativeNext, /file tool.*never through a heredoc/);
  for (const request of nativeRequests) {
    const [, file] = request.submit.match(/--answer '([^']+)'$/);
    assert.ok(!file.startsWith(SCRATCH + path.sep + 'submit-command'), file);
    folders.add(path.dirname(file));
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'other users of this computer cannot read the answer');
    fs.writeFileSync(file, fence(planReview()));
    if (request.provider === 'claude') assert.match(request.submit, /--model 'opus\[1m\]' /);
    const r = spawnSync(fs.existsSync('/bin/zsh') ? '/bin/zsh' : 'sh', ['-c', request.submit.replace('<model it ran>', 'some-model')], { cwd: SCRATCH, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(file), false, 'an accepted answer file is removed');
  }
  assert.equal(waitDoc('plan', runId).status, 'completed');
  assert.deepEqual([...folders].filter(dir => fs.existsSync(dir)), [], 'their folder goes with the run');
});

test('submit refuses reused, unknown and expired requests, other identities, malformed answers and files inside the repository', () => {
  const repo = makeRepo('refusals');
  const { runId } = beginPlan(repo);
  const [first, second] = waitDoc('plan', runId).nativeRequests.sort((a, b) => a.provider.localeCompare(b.provider));
  const good = { input: fence(planReview()) };
  refused(submit(first, { provider: 'codex' }), /asks for claude opus, not codex opus/, good);
  refused(submit(first, { model: 'haiku' }), /asks for claude opus, not claude haiku/, good);
  refused(submit(second, { provider: 'opencode', model: 'host/own-model' }), /asks for codex \(any model\), not opencode host\/own-model/, good);
  refused(submit(first, { model: 'haiku', extra: ['--reason', 'it was faster'] }), /user authorized/, good);
  refused(submit(first), /no complete JSON block/, { input: 'Looks good to me.' });
  refused(submit({ ...first, id: `native-${'0'.repeat(32)}` }), /not pending/, good);
  refused(submit({ ...first, id: '../../config' }), /must be a request ID/, good);
  const inside = path.join(repo, 'answer.md'), outside = path.join(SCRATCH, 'answer.md');
  for (const file of [inside, outside]) fs.writeFileSync(file, fence(planReview()));
  const withFile = file => submit(first).map(arg => (arg === '-' ? file : arg));
  refused(withFile(inside), /keep the answer file outside the repository/);
  fs.rmSync(inside);
  ok(withFile(outside));
  refused(submit(first), /not pending/, good);
  const file = path.join(HOME, 'native', `${second.id}.json`);
  const request = common.readJsonIfExists(file);
  common.writeJson(file, { ...request, expiresAt: '2026-01-01T00:00:00.000Z' });
  refused(submit(second), /not pending/, good);
  const doc = waitDoc('plan', runId);
  assert.equal(doc.nativeRequests, undefined);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
});

test('an authorised substitute is accepted, recorded and warned about', () => {
  const repo = makeRepo('substitute');
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests) answer(request, planReview(), request.provider === 'claude' ? { provider: 'cursor', model: 'composer', extra: ['--reason', 'user authorized: use Cursor today'] } : {});
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'completed');
  assert.ok(doc.warnings.some(w => /answered by cursor composer instead of claude opus \(user authorized: use Cursor today\)/.test(w)), JSON.stringify(doc.warnings));
});

test('--failed runs the lane in the background without spending the retry; a lane without a CLI fails', () => {
  const repo = makeRepo('failed');
  const FAKE_CODEX = path.join(SCRATCH, 'codex-answer.md');
  fs.writeFileSync(FAKE_CODEX, fence(planReview()));
  const { runId } = beginPlan(repo, ['--native'], { env: { FAKE_CODEX } });
  for (const request of waitDoc('plan', runId).nativeRequests) {
    if (request.provider === 'codex') ok(['native', 'submit', '--request', request.id, '--failed', 'no Codex thread available']);
    else answer(request, planReview());
  }
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'completed', JSON.stringify(doc));
  assert.equal(fs.readFileSync(CODEX_LOG, 'utf8'), 'ran\n');
  assert.equal(common.loadRun(HOME, runId).rounds[0].attempts.length, 1);
  assert.ok(doc.warnings.some(w => /could not start this reviewer \(no Codex thread available\); it ran in the background instead/.test(w)), JSON.stringify(doc.warnings));

  const only = { cli: 'native', provider: 'cursor', model: 'composer' };
  writeCrossDebateConfig(XDG, { lead: only, challenger: only });
  const lone = beginPlan(makeRepo('failed-lone'), []);
  const { nativeRequests } = waitDoc('plan', lone.runId);
  for (const request of nativeRequests) { assert.deepEqual([request.provider, request.model], ['cursor', 'composer']); ok(['native', 'submit', '--request', request.id, '--failed', 'not signed in']); }
  const failed = waitDoc('plan', lone.runId);
  assert.notEqual(failed.status, 'completed');
  assert.match(JSON.stringify(failed), /could not start this reviewer: not signed in/);
});

test('cleaning up after a dead worker removes only its own request and folder, also when it had no request', () => {
  const target = path.join(SCRATCH, 'victim');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
  fs.writeFileSync(path.join(HOME, 'victim.json'), '{}');
  const { pid } = spawnSync('true');
  const { id } = pendingRequest('11111111-1111-4111-8111-111111111113', { id: '../victim', pid });
  const repo = makeRepo('sweep');
  const inGitDir = name => path.join(repo, '.git', name);
  const [dead, live, link, other] = [`.debate-native-${pid}-abc123`, `.debate-native-${process.pid}-abc123`, `.debate-native-${pid}-link12`, '.debate-native-mine'].map(inGitDir);
  for (const dir of [dead, live, other]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'brief.md'), 'x'); }
  fs.symlinkSync(target, link);
  // Like the folder of another user in a shared temporary directory.
  const locked = inGitDir(`.debate-native-${pid}-locked`);
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'brief.md'), 'x');
  fs.chmodSync(locked, 0o500);
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests ?? []) answer(request, planReview());
  const { status } = waitDoc('plan', runId);
  fs.chmodSync(locked, 0o700);
  assert.equal(status, 'completed', 'a folder that cannot be removed does not stop the review');
  assert.equal(fs.existsSync(path.join(HOME, 'native', `${id}.json`)), false, 'the dead request is gone');
  assert.deepEqual([dead, live, link, other].map(file => fs.existsSync(file)), [false, true, true, true]);
  assert.ok(fs.existsSync(path.join(HOME, 'victim.json')) && fs.existsSync(path.join(target, 'keep.txt')));
});

// ---------- hooks ----------

let requests = 0;
/** A pending request whose worker is this process, as the review worker writes it. */
function pendingRequest(runId, extra = {}) {
  const id = `native-${common.sha256(`${runId}-${requests++}`).slice(0, 32)}`, file = path.join(HOME, 'native', `${id}.json`);
  common.writeJson(file, {
    schema: 'debate.native-request.v1', id, runId, kind: 'plan', round: 1, attempt: 1, role: 'primary', seat: 'opencode', sessionId: 'owner', provider: 'claude', model: null, effort: null,
    cwd: SCRATCH, checkout: SCRATCH, task: `Cross-Agent Review request ${id}.`, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), pid: process.pid, handedOutAt: null, reviewer: null, answer: null, ...extra,
  });
  return { id, text: `Cross-Agent Review request ${id}. You are a read-only reviewer.`, close: () => fs.rmSync(file) };
}
const hook = (agent, event, payload, env = {}) => handleHook(agent, event, payload, { home: HOME, env });
/** One session per host: prompt in plan mode, prompt outside it, present a finished plan, and commit. */
function sessionOn(agent, id, cwd) {
  if (agent === 'claude' || agent === 'codex') {
    const base = { session_id: id, cwd };
    return {
      planPrompt: text => hook(agent, 'UserPromptSubmit', { ...base, permission_mode: 'plan', prompt: text }),
      prompt: (text, env) => hook(agent, 'UserPromptSubmit', { ...base, permission_mode: 'default', prompt: text }, env),
      finishPlan: () => (agent === 'claude'
        ? hook(agent, 'PreToolUse', { ...base, permission_mode: 'plan', tool_name: 'ExitPlanMode', tool_input: {} })
        : hook(agent, 'Stop', { ...base, permission_mode: 'plan', last_assistant_message: '<proposed_plan>\n# P\n</proposed_plan>' })),
      stop: () => hook(agent, 'Stop', { ...base, permission_mode: 'default', last_assistant_message: 'done' }),
      push: () => hook(agent, 'PreToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'git push' } }),
    };
  }
  if (agent === 'opencode') {
    const base = { sessionID: id, directory: cwd };
    return {
      planPrompt: text => hook(agent, 'session.prompt', { ...base, agent: 'plan', promptText: text }),
      prompt: (text, env) => hook(agent, 'session.prompt', { ...base, agent: 'build', promptText: text }, env),
      finishPlan: () => hook(agent, 'session.idle', { ...base, agent: 'plan', lastMessage: '<proposed_plan>\n# P\n</proposed_plan>' }),
      stop: () => hook(agent, 'session.idle', { ...base, agent: 'build', lastMessage: 'done' }),
      push: () => hook(agent, 'tool.execute.before', { ...base, tool: 'shell', args: { command: 'git push' } }),
    };
  }
  const transcriptPath = path.join(SCRATCH, `${id}.jsonl`);
  let index = 0, lastUserInput = '';
  const step = (source, type, content) => fs.appendFileSync(transcriptPath, `${JSON.stringify({ step_index: index++, source, type, status: 'DONE', content })}\n`);
  const send = (event, extra, env) => hook(agent, event, { hookEventName: event, conversationId: id, rootConversationId: id, cwd, workspacePaths: [cwd], transcriptPath, lastUserInput, ...extra }, env);
  const user = (text, env) => { lastUserInput = text; step('USER_EXPLICIT', 'USER_INPUT', `<USER_REQUEST>\n${text}\n</USER_REQUEST>`); return send('PreInvocation', { invocationNum: 0 }, env); };
  const stop = (text) => { step('MODEL', 'PLANNER_RESPONSE', text); return send('Stop', { fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL', error: '' }); };
  return {
    planPrompt: text => user(`/plan ${text}`), prompt: user,
    finishPlan: () => stop('<proposed_plan>\n# P\n</proposed_plan>'), stop: () => stop('done'),
    push: () => send('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'git push', Cwd: cwd } } }),
  };
}

test('on every host a reviewer session skips the plan reminder and plan gate while its request is pending, and only then', () => {
  for (const agent of ['claude', 'codex', 'opencode', 'agy']) {
    const repo = makeRepo(`reviewer-${agent}`);
    const session = sessionOn(agent, `rev-${agent}`, repo);
    const planText = result => JSON.stringify(result.output ?? '').includes('debate-plan');
    assert.ok(planText(session.planPrompt('make a plan')), `${agent}: an ordinary plan-mode session is reminded`);
    assert.ok(planText(session.finishPlan()), `${agent}: and gated`);
    const request = pendingRequest('11111111-1111-4111-8111-111111111111');
    assert.equal(session.planPrompt(request.text).output, null, `${agent}: no reminder for the reviewer`);
    assert.equal(session.finishPlan().output, null, `${agent}: no plan gate`);
    assert.ok(!planText(session.prompt('go on', { T3CODE_THREAD_ID: 't' })), `${agent}: no app reminder either`);
    assert.ok(session.push().output, `${agent}: the Git gate stays`);
    const other = sessionOn(agent, `other-${agent}`, repo);
    assert.ok(planText(other.planPrompt(request.text)), `${agent}: a request is tied to one session`);
    request.close();
    assert.ok(planText(session.planPrompt('and now a plan of my own')), `${agent}: an ordinary session again`);
    assert.ok(planText(session.finishPlan()), agent);
  }
});

test('a damaged file among the requests turns no gate off', () => {
  const repo = makeRepo('damaged');
  const session = sessionOn('claude', 's-damaged', repo);
  const dir = path.join(HOME, 'native');
  fs.mkdirSync(dir, { recursive: true });
  const files = ['answer.json', `native-${'a'.repeat(32)}.json`].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, 'My review: {');
  try {
    assert.match(JSON.stringify(session.planPrompt(`Cross-Agent Review request native-${'a'.repeat(32)}.`).output), /debate-plan/);
    assert.match(JSON.stringify(session.finishPlan().output), /debate-plan/);
  } finally { for (const file of files) fs.rmSync(file); }
});

test('only the task itself makes a session the reviewer, not a mention of the request', () => {
  const repo = makeRepo('mention');
  const request = pendingRequest('11111111-1111-4111-8111-111111111114');
  assert.match(JSON.stringify(sessionOn('claude', 's-mention', repo).planPrompt(`how far is ${request.id}?`).output), /debate-plan/);
  assert.equal(sessionOn('claude', 's-real', repo).planPrompt(`# Task\n\n  ${request.text.replaceAll(' ', '\n  ')}`).output, null, 'an app may wrap or indent it');
  request.close();
});

test('an owner known to the hooks under another session ID is not taken for the reviewer, in any worktree', () => {
  const repo = makeRepo('alias');
  const { runId } = ok(['code', 'begin', '--seat', 'claude', '--session', 'workflow-1', '--cwd', repo]);
  ok(['code', 'bind-session', '--run', runId, '--seat', 'claude', '--session', 'workflow-1', '--hook-session', 'hook-1', '--reason', 'user confirmed: same conversation']);
  const elsewhere = path.join(SCRATCH, 'alias-other');
  git(repo, 'worktree', 'add', '-q', '-b', 'other', elsewhere);
  const request = pendingRequest(runId, { kind: 'code', seat: 'claude', sessionId: 'workflow-1', repoKey: common.repoIdentity(repo).repoKey });
  assert.match(JSON.stringify(sessionOn('claude', 'hook-1', elsewhere).planPrompt(request.text).output), /debate-plan/);
  request.close();
});

test('a reviewer session is still held by an unfinished review of its own, and a repeated prompt still counts as a new one', () => {
  const repo = makeRepo('reviewer-stop');
  const session = sessionOn('claude', 'rev-stop', repo);
  const request = pendingRequest('11111111-1111-4111-8111-111111111112');
  for (const generation of [1, 2]) { session.prompt(request.text); assert.equal(common.loadSession(HOME, 'claude', 'rev-stop').generation, generation); }
  assert.equal(session.stop().output, null);
  const runId = beginCode(repo, 'rev-stop');
  assert.match(session.stop().output.reason, new RegExp(runId));
  request.close();
});

test('the session that owns the run is never treated as its reviewer', () => {
  const repo = makeRepo('own-run');
  const { runId } = ok(['plan', 'review', '--seat', 'claude', '--session', 's-own', '--cwd', repo, '--new', '--plan', startPlan(repo).file, '--native']);
  const { nativeRequests } = waitDoc('plan', runId);
  const own = sessionOn('claude', 's-own', repo);
  assert.match(JSON.stringify(own.planPrompt(nativeRequests[0].task).output), /debate-plan/);
  const rebound = pendingRequest(runId, { sessionId: 'another-owner' });
  assert.match(JSON.stringify(own.planPrompt(rebound.text).output), /debate-plan/, 'its runs are known from the session too');
  rebound.close();
  const reviewer = sessionOn('codex', 's-own-reviewer', repo);
  assert.equal(reviewer.planPrompt(nativeRequests[0].task).output, null);
  for (const request of nativeRequests) answer(request, planReview());
  waitDoc('plan', runId);
  assert.match(JSON.stringify(reviewer.planPrompt('plan something').output), /debate-plan/);
});

test('Stop blocks until wait has handed out every pending request, then lets the turn end', () => {
  const repo = makeRepo('stop-gate');
  const runId = beginCode(repo, 's-stop');
  ok(['code', 'review', '--run', runId, '--native']);
  const session = sessionOn('claude', 's-stop', repo);
  const until = Date.now() + 15_000;
  while (!native.pendingRequests(HOME, runId).length) { assert.ok(Date.now() < until, 'no request appeared'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }
  const blocked = session.stop();
  assert.match(blocked.output.reason, new RegExp(`needs reviewers that you start.*code wait --run ${runId} --max-wait 180s --compact`));
  const { nativeRequests: [main] } = waitDoc('code', runId);
  assert.equal(session.stop().output, null, 'handed out, and the reviewer (a subagent, say) never contacted our hooks');
  answer(main, codeDocs.main);
  const { doc } = answerAll('code', runId, codeDocs);
  assert.equal(doc.status, 'completed');
  assert.match(session.stop().output.reason, /awaiting a verdict/);
});
