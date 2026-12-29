import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git as gitc, commitAll } from './helpers/repo.mjs';
import {
  FIX, SKILL, SCRATCH, HOME, XDG, BIN, common,
  plan, code, local, recovery, makeRepo, cli, readFix, writeRelayResult,
  PLAN_BODY, PLAN_REVISED, SEAT, SESSION, newPlanRun, REVIEWER, SECOND_REVIEWER, attemptRelayDir,
  runReviewRound, startPairedAttempt, failBothAttempts, acceptedPlan, settledPlan, installPairedCli, hookPayload, hook,
  ingestFixture, startCodeRoundAndAttempt, cleanVerdict,
} from './helpers/workflow.mjs';

// ---------- entry points ----------

test('failure diagnostics classify and redact results, while served-model identity requires runtime evidence', () => {
  const details = recovery.failureDetails({ status: 'failed', error: 'claude returned an error result (success)', finalMessage: 'Rate limit reached. Resets at 03:00 UTC\napi_key=private-value', stderrTail: 'https://user:password@example.test' });
  assert.equal(details.failureClass, 'rate_limited');
  assert.match(details.resetHint, /03:00 UTC/);
  assert.doesNotMatch(JSON.stringify(details), /private-value|user:password/);
  assert.equal(recovery.failureDetails({ status: 'codex_unavailable' }).failureClass, 'cli_unavailable');
  assert.equal(recovery.failureDetails({ status: 'timeout' }).failureClass, 'timeout');
  for (const stderrTail of ['permission requested: external_directory (/tmp/*); auto-rejecting', 'auto-rejecting']) {
    const denied = recovery.failureDetails({ stderrTail }, 'backend');
    assert.equal(denied.failureClass, 'sandbox_denied');
    assert.match(denied.resetHint, /external_directory can block reads too/);
  }
  const eventsPath = path.join(SCRATCH, 'no-route-events.jsonl');
  fs.writeFileSync(eventsPath, `${JSON.stringify({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: agent-platform/m' } })}\n`);
  const noRoute = { status: 'failed', finalMessage: '', eventsPath, isolated: true };
  assert.match(recovery.failureDetails(noRoute, 'relay').resetHint, /opencodeKeepPlugins in .*config\.json/);
  assert.equal(recovery.failureDetails({ ...noRoute, isolated: false }, 'relay').resetHint, null, 'only an isolated run gets the keep-plugin hint');
  assert.doesNotMatch(recovery.diagnostic('HTTPS://sample-marker@example.test https:///sample-marker@example.test'), /sample-marker/);
  assert.doesNotMatch(recovery.diagnostic('\x1b[31mhttps://user:sample-marker@example.test'), /sample-marker/);
  assert.doesNotMatch(recovery.diagnostic('https://example.test/r?access_%74oken=sample-marker'), /sample-marker/);
  assert.equal(recovery.diagnostic('x'.repeat(3000)).length, 2048);
  const dir = path.join(SCRATCH, 'identity');
  writeRelayResult(dir, { extra: { model: 'requested-alias' } });
  assert.deepEqual(recovery.modelIdentity(dir), { requestedModel: 'requested-alias', servedModel: null });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ type: 'system', subtype: 'init', model: 'actual-model' }));
  assert.equal(recovery.modelIdentity(dir).servedModel, 'actual-model');
});

test('resume audits authorization, rejects cross-session and changed input, preserves attempts and spends no new automatic retry', () => {
  const file = path.join(SCRATCH, 'resume-plan.md');
  fs.writeFileSync(file, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: file, origin: 'file' });
  plan.startRound(HOME, runId, PLAN_BODY);
  failBothAttempts(runId, { finalMessage: 'Reviewer relay crashed' });
  const auth = { seat: SEAT, session: SESSION, reason: 'user authorized: retry now' };
  assert.equal(plan.reviewDoc(common.loadRun(HOME, runId)).needsUserDecision, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: { ...auth, session: 'different' } }), /original seat\/session/);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: { ...auth, reason: 'retry' } }), /actual choice/);
  fs.appendFileSync(file, 'new input');
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: auth }), /plan file changed/);
  fs.writeFileSync(file, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER, { resume: auth });
  let loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { status: 'failed' });
  let run = plan.ingestPlanReview(HOME, runId, 1, 3, loc.relayDir);
  assert.equal(run.status, 'stopped');
  assert.equal(run.rounds.length, 1);
  assert.equal(run.retryUsed, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /retry/);
  plan.startAttempt(HOME, runId, { ...REVIEWER, implementer: 'claude', lane: 'selected' }, { resume: { ...auth, reviewerLane: 'selected' } });
  loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json'), readOnlyViolation: false });
  run = plan.ingestPlanReview(HOME, runId, 1, 4, loc.relayDir);
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.recoveries.length, 2);
  assert.equal(run.warnings.some(w => (w.match(/Historical failure/g) || []).length > 1), false);
  assert.equal(run.recoveries[1].overrides.reviewer, 'selected');
  assert.equal(run.rounds[0].attempts.length, 4);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: auth }), /exhausted failed/);
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  const fin = plan.finishPlan(HOME, runId);
  assert.equal(fin.outcome, 'completed');
  assert.doesNotMatch(fin.reviewSection, /reviewer claude/);
  assert.doesNotMatch(fin.reviewSection, /This round is unreviewed/);
  assert.equal(common.statsRowFromRun(common.loadRun(HOME, runId)).agents.length, 4);
});

test('a finished failure in a later round resumes despite an old completed outcome and expires the old receipt', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  plan.startRound(HOME, runId, PLAN_REVISED);
  failBothAttempts(runId);
  common.updateRun(HOME, runId, r => { r.status = 'finished'; r.outcome = 'completed'; r.finishedAt = '2020-01-01T00:00:00Z'; r.plan.firstFinishedAt = r.finishedAt; r.plan.receipt = { digest: 'legacy' }; return r; });
  const run = plan.startAttempt(HOME, runId, REVIEWER, { resume: { seat: SEAT, session: SESSION, reason: 'user authorized: try again' } });
  assert.equal(run.plan.receipt, null);
  assert.equal(run.plan.firstFinishedAt, null);
  assert.equal(run.finishedAt, null);
  assert.equal(run.outcome, null);
  assert.equal(run.recoveries[0].priorReceipt.digest, 'legacy');
  assert.equal(run.rounds.length, 2);
});

test('later plan recovery validates that round’s file or stdin snapshot, not the original source file', () => {
  for (const origin of ['file', 'stdin']) {
    const original = path.join(SCRATCH, `original-${origin}.md`);
    const revised = path.join(SCRATCH, `revised-${origin}.md`);
    fs.writeFileSync(original, PLAN_BODY);
    fs.writeFileSync(revised, PLAN_REVISED);
    const runId = newPlanRun({ sourcePath: original, origin: 'file' });
    runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
    plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
    plan.startRound(HOME, runId, PLAN_REVISED, { sourcePath: origin === 'file' ? revised : null, origin });
    failBothAttempts(runId);
    const run = common.loadRun(HOME, runId);
    const auth = { seat: SEAT, session: SESSION, reason: 'user authorized: retry the unchanged revised input' };
    fs.unlinkSync(original);
    assert.doesNotThrow(() => recovery.validateResume(run, auth, HOME));
    fs.appendFileSync(revised, 'changed live source');
    if (origin === 'file') assert.throws(() => recovery.validateResume(run, auth, HOME), /plan file changed/);
    else assert.doesNotThrow(() => recovery.validateResume(run, auth, HOME));
  }
});

test('scope transitions support live worktrees backed by bare repositories but still reject missing worktrees', () => {
  const seed = makeRepo();
  const bare = path.join(SCRATCH, 'scope-bare.git');
  const worktree = path.join(SCRATCH, 'scope-bare-worktree');
  gitc(SCRATCH, 'clone', '--quiet', '--bare', seed, bare);
  gitc(SCRATCH, '--git-dir', bare, 'worktree', 'add', '--quiet', worktree, 'main');
  const disabled = common.changeRepositoryScope(worktree, false, HOME);
  assert.deepEqual(disabled.worktrees, [fs.realpathSync(worktree)]);
  assert.equal(common.repositoryScope(worktree).enabled, false);
  assert.equal(common.changeRepositoryScope(worktree, true, HOME).enabled, true);
  const other = path.join(SCRATCH, 'scope-bare-other');
  gitc(worktree, 'worktree', 'add', '--quiet', '-b', 'other', other);
  fs.renameSync(other, `${other}-moved`);
  assert.throws(() => common.changeRepositoryScope(worktree, false, HOME), /cannot inspect 1 linked worktree\(s\).*worktree prune -v.*worktree repair <new-path>/);
  assert.equal(common.repositoryScope(worktree).enabled, true);
});

test('scope transitions revoke approvals across worktrees, refuse active or uncheckable worktrees, and preserve disabled target routing', () => {
  const repo = makeRepo();
  const linked = path.join(SCRATCH, 'transition-linked');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const ids = [common.repoIdentity(repo), common.repoIdentity(linked)];
  for (const id of ids) common.updateLedger(HOME, id, l => { l.approvals.push({ approvalId: id.repoKey, consumedAt: null }); return l; });
  const disabled = common.changeRepositoryScope(repo, false, HOME);
  assert.equal(disabled.supersededApprovals, 2);
  for (const id of ids) assert.match(common.loadLedger(HOME, id.repoKey).approvals[0].consumedAt, /scope-disable/);
  common.updateLedger(HOME, ids[1], l => { l.approvals.push({ approvalId: 'while-off', consumedAt: null }); return l; });
  assert.equal(common.changeRepositoryScope(repo, true, HOME).supersededApprovals, 1);
  common.updateLedger(HOME, ids[1], l => { l.active = { runId: 'active' }; return l; });
  assert.throws(() => common.changeRepositoryScope(repo, false, HOME), /active candidates/);
  assert.equal(common.repositoryScope(repo).enabled, true);
  common.updateLedger(HOME, ids[1], l => { l.active = null; return l; });
  fs.renameSync(linked, `${linked}-moved`);
  const gone = path.join(SCRATCH, 'transition-gone');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'gone', gone);
  fs.rmSync(gone, { recursive: true });
  assert.throws(() => common.changeRepositoryScope(repo, false, HOME), /cannot inspect 2 linked worktree\(s\).*git worktree prune -v/);
  fs.renameSync(`${linked}-moved`, linked);
  gitc(repo, 'worktree', 'prune');
  common.changeRepositoryScope(repo, false, HOME);
  const enabled = makeRepo();
  const decide = (command, cwd = enabled) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(decide(`git -C '${repo}' push origin main`).decision, 'pass');
  assert.equal(decide(`cd '${repo}' && git push origin main`).decision, 'pass');
  assert.equal(decide(`git -C '${enabled}' push origin main`, repo).decision, 'deny');
  for (const cmd of ['env GIT_DIR=.git git push origin main', 'sudo git push origin main', 'git push origin main | tee log', 'git --git-dir=.git push origin main']) assert.equal(decide(cmd, repo).decision, 'deny', cmd);
  assert.equal(decide(`git -C '${repo}' push origin main && git -C '${enabled}' push origin main`).decision, 'deny');
  for (const seat of ['claude', 'codex']) assert.equal(hook(seat, 'PreToolUse', hookPayload('target-test', enabled, { tool_name: 'Bash', tool_input: { command: 'git push origin main', workdir: repo } })).output, null);
});

test('repository scope defaults on, also in a clone, and explicit opt-out applies to linked worktrees', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  assert.equal(common.repositoryScope(repo).configured, null);
  assert.equal(common.repositoryScope(repo).enabled, true);
  assert.equal(common.repositoryScope(SCRATCH).enabled, false);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  for (const seat of ['claude', 'codex']) {
    const sid = `scope-${seat}`;
    const payload = hookPayload(sid, repo, { permission_mode: 'plan', last_assistant_message: '<proposed_plan>unreviewed</proposed_plan>' });
    assert.equal(hook(seat, 'SessionStart', payload).output, null);
    assert.equal(hook(seat, 'UserPromptSubmit', payload).output, null);
    assert.equal(hook(seat, 'Stop', payload).output, null);
    assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'ExitPlanMode', tool_input: {} }).output, null);
    assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'Bash', tool_input: { command: 'git push origin main' } }).output, null);
    assert.equal(common.loadSession(HOME, seat, sid).generation, 1);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey), null);
  }
  const linked = path.join(SCRATCH, 'scope-linked');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
  assert.equal(common.repositoryScope(linked).enabled, false);
  assert.equal(cli('scope', ['enable', '--cwd', linked]).status, 0);
  assert.equal(common.repositoryScope(repo).enabled, true);
  assert.equal(common.repositoryScope(linked).enabled, true);
  const clone = path.join(SCRATCH, 'scope-clone');
  gitc(SCRATCH, 'clone', '--quiet', repo, clone);
  const cloned = common.repositoryScope(clone);
  assert.deepEqual([cloned.configured, cloned.effective], [null, true], 'the setting is local, so a clone starts from the default');
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(common.repositoryScope(linked).enabled, false);
  gitc(repo, 'config', '--local', 'debate.enabled', 'invalid');
  const invalid = common.repositoryScope(repo);
  assert.equal(invalid.configured, null);
  assert.equal(invalid.enabled, false);
  assert.equal(invalid.effective, false);
  assert.equal(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0], /defaulting to disabled/);
});

test('an unborn Git session reviews its root commit and can approve that commit for push', () => {
  const repo = path.join(SCRATCH, 'root-candidate');
  fs.mkdirSync(repo);
  gitc(repo, 'init', '-q', '-b', 'main');
  gitc(repo, 'config', 'user.email', 'test@example.com');
  gitc(repo, 'config', 'user.name', 'Test');
  const sid = 'root-session';
  assert.equal(hook('codex', 'SessionStart', hookPayload(sid, repo)).output, null);
  const base = common.emptyTreeSha(repo);
  const first = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json;
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(cli('code', ['waive', '--run', first.runId, '--reason', 'user approved: abandon before first commit']).json.outcome, 'abandoned');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active, null);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(cli('scope', ['enable', '--cwd', repo]).status, 0);
  const begun = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true, JSON.stringify(begun));
  fs.writeFileSync(path.join(repo, 'app.py'), 'print(1)\n');
  const root = commitAll(repo, 'feat: root');
  assert.equal(code.adoptionCheck(repo, { reason: 'observed local root commit' }).baseSha, base);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, begun.runId), { skipLanes: true }).ok, true);
  const snapshot = local.snapshotWorkingTree(repo, { base });
  assert.equal(snapshot.pr.emptyBase, true);
  assert.match(gitc(snapshot.dir, 'diff', `${base}..HEAD`), /app\.py/);
  snapshot.cleanup();
  startCodeRoundAndAttempt(begun.runId);
  ingestFixture(begun.runId, 'backend-clean.json');
  assert.equal(cleanVerdict(begun.runId).next, 'stop');
  assert.equal(cli('code', ['finish', '--run', begun.runId]).json.outcome, 'passed');
  assert.equal(hook('codex', 'Stop', hookPayload(sid, repo)).output, null);
  const remote = path.join(SCRATCH, 'github.com', 'owner', 'root.git');
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  gitc(SCRATCH, 'init', '--bare', '-q', remote);
  gitc(repo, 'remote', 'add', 'origin', remote);
  const approval = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push root commit to origin main']).json;
  assert.equal(approval.ok, true, JSON.stringify(approval));
  assert.equal(approval.approval.commitSha, root);
});

test('unreadable local config read disables automation with a diagnostic', () => {
  const repo = makeRepo();
  const configPath = path.join(repo, '.git', 'config');
  const before = fs.readFileSync(configPath, 'utf8');
  const shimBin = path.join(SCRATCH, 'config-read-failure-bin');
  fs.mkdirSync(shimBin);
  const realGit = fs.realpathSync(path.join(BIN, 'git'));
  fs.writeFileSync(path.join(shimBin, 'git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'config' && args.includes('--local') && args.includes('--get-all')) {
  process.stderr.write('fatal: unable to read local config\\n');
  process.exit(128);
}
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`, { mode: 0o700 });
  const result = cli('scope', ['status', '--cwd', repo], { env: { PATH: `${shimBin}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(result.json.identity, null);
  assert.equal(result.json.configured, null);
  assert.equal(result.json.enabled, false);
  assert.equal(result.json.effective, false);
  assert.deepEqual(result.json.warnings, ['invalid or unreadable local debate.enabled; defaulting to disabled']);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('scope status is read-only, ignores global/system/includes, accepts Git booleans and symlinks, and takes effect in a running session', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const isolated = path.join(SCRATCH, 'status-only-home');
  const configPath = path.join(repo, '.git', 'config');
  const before = fs.readFileSync(configPath, 'utf8');
  const result = cli('scope', ['status', '--cwd', repo], { env: { DEBATE_HOME: isolated } });
  assert.equal(result.json.effective, true);
  assert.equal(fs.existsSync(isolated), false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  const global = path.join(SCRATCH, 'ignored-config');
  fs.writeFileSync(global, '[debate]\n enabled = false\n');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const r = cli('scope', ['status', '--cwd', repo], { env: { [key]: global } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.enabled, true);
  }
  gitc(repo, 'config', 'include.path', global);
  assert.equal(common.repositoryScope(repo).enabled, true);
  gitc(repo, 'config', 'debate.enabled', 'yes');
  assert.equal(common.repositoryScope(repo).enabled, true);
  gitc(repo, 'config', 'debate.enabled', 'no');
  assert.equal(common.repositoryScope(repo).configured, false);
  assert.equal(common.repositoryScope(repo).enabled, false);
  const symlink = path.join(SCRATCH, 'repo-link');
  fs.symlinkSync(repo, symlink);
  assert.equal(common.repositoryScope(symlink).enabled, false);
  const sid = 'mid-session-scope';
  hook('codex', 'SessionStart', hookPayload(sid, repo));
  const prompted = () => hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'continue' })).output;
  assert.equal(prompted(), null);
  common.changeRepositoryScope(repo, true, HOME);
  assert.match(prompted().hookSpecificOutput.additionalContext, /debate-code:/);
  const nonrepo = hookPayload('nonrepo-metadata', SCRATCH, { permission_mode: 'plan' });
  for (const seat of ['claude', 'codex']) {
    assert.equal(hook(seat, 'SessionStart', nonrepo).output, null);
    assert.equal(hook(seat, 'UserPromptSubmit', nonrepo).output, null);
    assert.equal(common.loadSession(HOME, seat, 'nonrepo-metadata').generation, 1);
  }
});

test('explicit plan and code workflows remain available without enrollment in both seats', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(undefined, { enrolled: false });
    common.changeRepositoryScope(repo, false, HOME);
    const sid = `explicit-unenrolled-${seat}`;
    assert.equal(plan.finishPlan(HOME, acceptedPlan({ seat, sessionId: sid, cwd: repo })).outcome, 'completed');
    const begun = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]);
    assert.equal(begun.status, 0, begun.stderr);
    assert.equal(begun.json.ok, true);
    const payload = hookPayload(sid, repo);
    fs.appendFileSync(path.join(repo, 'app.py'), '# unreviewed change\n');
    assert.equal(hook(seat, 'UserPromptSubmit', payload).output, null);
    assert.equal(hook(seat, 'Stop', payload).output, null);
    for (const command of ['git commit --amend --no-edit', 'git push origin main']) {
      assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'Bash', tool_input: { command } }).output, null);
    }
    assert.equal(common.repositoryScope(repo).configured, false);
  }
});

test('review routing follows lane bindings and code preflight accepts the configured implementer', () => {
  const repo = makeRepo();
  const selected = plan.planPreflight('codex', repo, 'plan-main-claude');
  assert.equal(selected.ok, true, selected.reason);
  assert.equal(selected.reviewer.implementer, 'codex');
  assert.deepEqual(selected.reviewers.map(r => [r.role, r.implementer, r.lane]), [['primary', 'codex', 'plan-main-claude'], ['secondary-1', 'claude', 'plan-debate']]);
  assert.equal(selected.reviewers[1].model, 'model-c');
  assert.equal(selected.reviewers[1].effort, 'high');
  assert.equal(plan.planPreflight('codex', repo).reviewer.lane, 'plan-main');
  assert.equal(plan.planPreflight('codex', repo).reviewer.implementer, 'claude');
  assert.equal(plan.planPreflight('claude', repo).reviewer.lane, 'plan-main-claude');
  assert.equal(plan.planPreflight('codex', repo, 'missing-lane').ok, false);
  assert.match(plan.buildBrief(plan.newPlanRun({ seat: 'codex', sessionId: 'test', cwd: repo }), 1, PLAN_BODY, { implementer: 'opencode' }), /OpenCode plan agent/);
  const laneConfig = common.loadLaneConfig(repo);
  assert.equal(laneConfig.lanes['review-main'].source, 'global');
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude', { globalOnly: true }).reviewer.source, 'global');

  const fleetFile = path.join(XDG, 'cross-agent-review', 'config.json');
  const originalFleet = fs.readFileSync(fleetFile, 'utf8');
  try {
    const fleet = JSON.parse(originalFleet);
    fleet.lanes['plan-main'] = { cli: 'codex', model: 'model-d', effort: 'medium' };
    fleet.lanes['plan-debate'] = { cli: 'opencode', model: 'provider/model-e', variant: 'high' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    const rerouted = plan.planPreflight('codex', repo);
    assert.equal(rerouted.ok, true, rerouted.reason);
    assert.deepEqual(rerouted.reviewers.map(r => [r.lane, r.implementer, r.model, r.effort]), [
      ['plan-main', 'codex', 'model-d', 'medium'],
      ['plan-debate', 'opencode', 'provider/model-e', 'high'],
    ]);
  } finally {
    fs.writeFileSync(fleetFile, originalFleet);
  }

  const codeRepo = makeRepo();
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', 'dynamic-code-lanes', '--cwd', codeRepo]).json;
  fs.writeFileSync(path.join(codeRepo, 'candidate.txt'), 'review me\n');
  commitAll(codeRepo, 'feat: candidate');
  const codePreflight = code.codePreflight(HOME, common.loadRun(HOME, begun.runId));
  assert.equal(codePreflight.ok, true, JSON.stringify(codePreflight));

  // Repo-local .delegate or .cross-agent-review config files are ignored (global-only config)
  fs.mkdirSync(path.join(repo, '.delegate'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.delegate', 'config.json'), JSON.stringify({ version: 'delegate-fleet.v1', lanes: { 'plan-main-claude': { implementer: 'claude', model: 'rogue' } } }));
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude', { globalOnly: true }).reviewer.model, 'model-a');
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude').reviewer.source, 'global');
  const transcript = path.join(SCRATCH, 'runtime-model.jsonl');
  const run = plan.newPlanRun({ seat: 'claude', sessionId: 'model-observed', cwd: repo });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'observed-model' } }));
  common.updateSession(HOME, run.seat, run.sessionId, s => { s.transcriptPath = transcript; return s; });
  assert.equal(recovery.orchestratorModel(HOME, run), 'observed-model');
  fs.appendFileSync(transcript, '\n' + JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'other-model' } }));
  assert.equal(recovery.orchestratorModel(HOME, run), null);
});

test('--help works from a path with spaces without starting a review', () => {
  const beforeRuns = fs.readdirSync(path.join(HOME, 'runs'));
  const spaced = path.join(SCRATCH, 'home with spaces', 'debate');
  fs.cpSync(SKILL, spaced, { recursive: true });
  for (const args of [[], ['plan'], ['code'], ['review'], ['hook'], ['setup']]) {
    const r = spawnSync(process.execPath, [path.join(spaced, 'scripts', 'debate.mjs'), ...args, '--help'], { encoding: 'utf8', cwd: SCRATCH });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Usage|hook </);
  }
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'runs')), beforeRuns);
  const brief = plan.buildBrief(plan.newPlanRun({ seat: SEAT, sessionId: SESSION, cwd: SCRATCH }), 1, PLAN_BODY, REVIEWER);
  assert.match(brief, /Do not write files anywhere, including temp directories; do not run tests or builds/);
});

test('plan review pairs the seat-specific reviewer with plan-debate and combines both reports', () => {
  const { runId, relayDir, secondaryDir } = startPairedAttempt();
  const primary = readFix('plan-review-round1.json');
  writeRelayResult(relayDir, { doc: primary, readOnlyViolation: false });
  writeRelayResult(secondaryDir, { doc: { ...primary, plan_rating: 9, summary: 'The plan is strong, with the same two actionable observations.' }, readOnlyViolation: null });
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, [
    { role: 'primary', reviewer: REVIEWER, relayDir, exitCode: 0, seconds: 240 },
    { role: 'secondary-1', reviewer: SECOND_REVIEWER, relayDir: secondaryDir, exitCode: 0, seconds: 240 },
  ]);
  const round = run.rounds[0];
  const attempt = round.attempts[0];
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.reviewers.length, 2);
  assert.deepEqual(attempt.agents.map(a => [a.stage, a.lane]), [['primary', 'plan-main-claude'], ['secondary-1', 'plan-debate']]);
  assert.equal(round.review.reviews.length, 2);
  assert.equal(round.review.rating, 6, 'combined rating is conservative');
  assert.deepEqual(round.review.findings.map(f => f.id), ['F1', 'F2', 'S1', 'S2']);
  assert.deepEqual(round.review.assumptions.map(a => a.id), ['A1', 'B1']);
  assert.equal(round.review.reviews[1].findings[0].sourceId, 'F1');
  assert.equal(plan.reviewDoc(run).reviewerCount, 2);
  const verdict = {
    review_rating: 6,
    no_further_review: false,
    verdicts: round.review.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Validated by the orchestrator' })),
    contest_rulings: [],
    assumptions: round.review.assumptions.map(a => ({ id: a.id, resolution: 'kept_default', changed_plan: false })),
    missed: [],
  };
  const stopped = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, verdict);
  assert.equal(stopped.stopReason, 'no_changes');
});

test('detached plan wait joins overlapping reviewers and merges the secondary-first results in role order', async () => {
  const binDir = path.join(SCRATCH, 'paired-clis');
  const primary = readFix('plan-review-round1.json');
  installPairedCli(binDir, 'codex', primary);
  installPairedCli(binDir, 'claude', { ...primary, summary: 'Secondary review finished first.' });
  const source = path.join(SCRATCH, 'parallel-plan.md');
  fs.writeFileSync(source, PLAN_BODY);
  const started = cli('plan', ['review', '--new', '--seat', SEAT, '--session', 'parallel-wait', '--cwd', SCRATCH, '--plan', source, '--detach'],
    { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', FIRST_RELAY: 'claude', HOLD_RELAY: '1' } });
  assert.equal(started.json?.status, 'running', started.stdout + started.stderr);
  assert.match(started.json.wait, /--compact/);
  const { runId, artifacts: { attemptDir } } = started.json;
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(path.join(attemptDir, 'claude.finished'))) {
      assert.ok(Date.now() < deadline, 'secondary must finish while primary is running');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(cli('plan', ['wait', '--run', runId, '--max-wait', '1s']).json.status, 'running');
  } finally {
    fs.writeFileSync(path.join(attemptDir, 'release'), '');
  }
  const waited = cli('plan', ['wait', '--run', runId, '--max-wait', '10s']);
  assert.equal(waited.json?.runStatus, 'awaiting_verdict', waited.stdout + waited.stderr);
  assert.deepEqual(waited.json.reviews.map(r => [r.role, r.summary]), [['primary', primary.summary], ['secondary-1', 'Secondary review finished first.']]);
  assert.deepEqual(waited.json.findings.map(f => f.id), ['F1', 'F2', 'S1', 'S2']);
  const { json: compact, stdout } = cli('plan', ['wait', '--run', runId, '--compact']);
  assert.equal(stdout.trim(), JSON.stringify(compact));
  assert.deepEqual(compact.reviews[1].findingIds, ['S1', 'S2']);
  assert.deepEqual(compact.reviews[1].assumptionIds, ['B1']);
  assert.equal(compact.findings[2].sourceId, 'F1');
  assert.equal(compact.assumptions[1].sourceId, 'A1');
  for (const review of compact.reviews) {
    assert.ok(!('findings' in review || 'assumptions' in review));
    review.findings = review.findingIds.map(id => compact.findings.find(f => f.id === id));
    review.assumptions = review.assumptionIds.map(id => compact.assumptions.find(a => a.id === id));
    delete review.findingIds;
    delete review.assumptionIds;
  }
  assert.deepEqual(compact, waited.json);
  assert.deepEqual(cli('plan', ['wait', '--run', runId]).json, waited.json);
  assert.equal(fs.readFileSync(path.join(attemptDir, 'finished-order'), 'utf8'), 'claude\ncodex\n');
  const done = common.loadRun(HOME, runId);
  const attempt = done.rounds[0].attempts[0];
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.promptSizes.length, 2);
  for (const [i, name] of ['brief.md', 'brief-secondary-1.md'].entries()) {
    const brief = fs.readFileSync(path.join(attemptDir, name), 'utf8');
    assert.equal(attempt.promptSizes[i].briefBytes, Buffer.byteLength(brief));
    assert.equal(attempt.promptSizes[i].planBytes, Buffer.byteLength(PLAN_BODY));
    assert.ok(brief.includes(PLAN_BODY.trimEnd()));
    assert.doesNotMatch(brief, /promptSizes|planBytes|historyBytes|briefBytes/);
  }
  assert.equal(common.statsRowFromRun(done).promptSizes.length, 2);
  assert.equal(fs.existsSync(path.join(attemptDir, 'relay', 'result.json')), true);
  assert.equal(fs.existsSync(path.join(attemptDir, 'relay-secondary-1', 'result.json')), true);
});

test('paired review uses the saved snapshot and waits for the other relay after an early primary failure', () => {
  const binDir = path.join(SCRATCH, 'paired-failure-clis');
  for (const name of ['codex', 'claude']) installPairedCli(binDir, name, readFix('plan-review-round1.json'));
  const source = path.join(SCRATCH, 'saved-snapshot.md');
  fs.writeFileSync(source, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: source, origin: 'file' });
  plan.startRound(HOME, runId, fs.readFileSync(source, 'utf8'));
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  fs.writeFileSync(source, PLAN_REVISED);
  const worker = cli('plan', ['_worker', '--run', runId, '--round', '1', '--attempt', '1'],
    { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', FIRST_RELAY: 'codex', FAIL_RELAY: 'codex' } });
  assert.equal(worker.status, 0, worker.stdout + worker.stderr);
  const result = cli('plan', ['wait', '--run', runId, '--max-wait', '1s']);
  assert.equal(result.json?.runStatus, 'review_failed', result.stdout + result.stderr);
  assert.deepEqual(cli('plan', ['wait', '--run', runId, '--compact']).json, result.json);
  assert.equal(result.json.retryAvailable, true);
  assert.equal(result.json.reviewerFailures[0].stage, 'primary');
  assert.equal(result.json.failureDetails.failureClass, 'service_error', 'a silent nonzero exit is not a timeout');
  const round = common.loadRun(HOME, result.json.runId).rounds[0];
  assert.deepEqual(round.attempts[0].agents.map(a => [a.stage, a.status]), [['primary', 'failed'], ['secondary-1', 'completed']]);
  assert.equal(round.review, null);
  assert.equal(fs.readFileSync(path.join(result.json.artifacts.attemptDir, 'finished-order'), 'utf8'), 'codex\nclaude\n');
  for (const name of ['brief.md', 'brief-secondary-1.md']) {
    const brief = fs.readFileSync(path.join(result.json.artifacts.attemptDir, name), 'utf8');
    assert.ok(brief.includes(PLAN_BODY.trimEnd()));
    assert.ok(!brief.includes(PLAN_REVISED.trimEnd()));
  }
  fs.writeFileSync(path.join(common.runDir(HOME, runId), round.planPath), PLAN_REVISED);
  const retry = cli('plan', ['review', '--run', runId, '--retry'], { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0' } }).json;
  assert.match(retry.error, /stored plan snapshot changed/);
  assert.deepEqual(fs.readdirSync(retry.artifacts.attemptDir), [], 'neither reviewer launched');
});

test('bundled read-only reviewers distinguish in-worktree review artifacts from source edits', () => {
  const repo = makeRepo(), bin = path.join(SCRATCH, 'tripwire-cli'), xdg = path.join(bin, 'config');
  fs.mkdirSync(path.join(xdg, 'cross-agent-review'), { recursive: true });
  fs.writeFileSync(path.join(xdg, 'cross-agent-review', 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', lanes: {
    'plan-main': { cli: 'claude', model: 'primary' }, 'plan-debate': { cli: 'codex', model: 'secondary' },
  } }));
  const finalMessage = JSON.stringify(readFix('plan-review-round1.json'));
  const stub = (version, body) => `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('${version}'); process.exit(0); }
if (args[0] === 'app-server') process.exit(2);
const runs = path.join(process.env.DEBATE_HOME, 'runs'), id = fs.readdirSync(runs)[0];
const attempt = path.join(runs, id, 'round-1', 'attempt-1'), ready = path.join(process.env.XDG_CONFIG_HOME, id);
function waitFor(file) {
  const end = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (!fs.existsSync(file)) process.exit(2);
}
${body}`;
  fs.writeFileSync(path.join(bin, 'claude'), stub('2.1.0', `fs.writeFileSync(ready, '');
waitFor(ready + '.done');
if (process.env.EDIT) {
  const target = path.resolve(attempt, process.env.EDIT);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'unexpected');
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-tw', result: ${JSON.stringify(finalMessage)} }));
`), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), stub('codex-cli 0.99.0', `waitFor(ready);
fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(finalMessage)});
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-tw' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } }));
fs.writeFileSync(ready + '.done', '');
`), { mode: 0o755 });
  for (const [name, edit] of [['visible', ''], ['source', path.join(repo, 'app.py')], ['sibling', 'relay-secondary-1/unexpected.txt']]) {
    const home = path.join(repo, name);
    const options = { input: PLAN_BODY, env: { DEBATE_HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', EDIT: edit } };
    const started = cli('plan', ['review', '--new', '--plan', '-', '--seat', 'claude', '--session', name, '--cwd', repo, '--detach'], options);
    assert.equal(started.json?.status, 'running', started.stdout + started.stderr);
    const result = cli('plan', ['wait', '--run', started.json.runId, '--max-wait', '15s'], options);
    assert.equal(result.json?.status, edit ? 'failed' : 'completed', result.stdout + result.stderr);
    if (edit) assert.equal(result.json.failureDetails.failureClass, 'read_only_violation');
    const { attemptDir } = result.json.artifacts;
    for (const dir of ['relay', 'relay-secondary-1']) {
      const artifact = common.readJson(path.join(attemptDir, dir, 'result.json'));
      assert.equal(path.dirname(artifact.eventsPath), path.join(attemptDir, dir));
      assert.ok(fs.existsSync(artifact.eventsPath));
    }
  }
});

test('a failed secondary plan reviewer fails the paired attempt and remains retryable', () => {
  const { runId, relayDir, secondaryDir } = startPairedAttempt();
  writeRelayResult(relayDir, { doc: readFix('plan-review-round1.json'), readOnlyViolation: false });
  writeRelayResult(secondaryDir, { status: 'failed', extra: { error: 'OpenCode reviewer unavailable' } });
  const failed = plan.ingestPlanReview(HOME, runId, 1, 1, [
    { role: 'primary', reviewer: REVIEWER, relayDir, exitCode: 0 },
    { role: 'secondary-1', reviewer: SECOND_REVIEWER, relayDir: secondaryDir, exitCode: 1 },
  ]);
  assert.equal(failed.status, 'review_failed');
  assert.equal(failed.rounds[0].review, null);
  assert.equal(failed.rounds[0].attempts[0].agents.length, 2);
  assert.equal(failed.rounds[0].attempts[0].failureDetails.stage, 'secondary-1');
  assert.equal(plan.reviewDoc(failed).retryAvailable, true);
});

test('two failed relays retain both diagnoses and honor rate limit and read-only recovery rules', () => {
  const { runId, relayDir, secondaryDir } = startPairedAttempt();
  writeRelayResult(relayDir, { readOnlyViolation: true });
  writeRelayResult(secondaryDir, { status: 'failed', extra: { error: 'Rate limit reached' } });
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, { relayDir: secondaryDir }]);
  const doc = plan.reviewDoc(run);
  assert.deepEqual(doc.reviewerFailures.map(f => [f.stage, f.failureClass]), [['primary', 'read_only_violation'], ['secondary-1', 'rate_limited']]);
  assert.equal(doc.retryAvailable, false);
  assert.equal(doc.needsUserDecision, true);
  assert.throws(() => recovery.validateResume(run, { seat: SEAT, session: SESSION, reason: 'user authorized: retry' }, HOME), /remediate/);
});

for (const [label, report, diagnosis] of [
  ['invalid JSON review', { doc: { summary: 'Add tests for the quota reset.' } }, 'bad_output'],
  ['non-JSON review', { extra: { finalMessage: 'Test the quota reset.' } }, 'bad_output'],
  ['watchdog timeout', { status: 'timeout', extra: { finalMessage: 'Test the quota reset.' } }, 'timeout'],
  ['changed report', { doc: readFix('plan-review-round1.json') }, 'read_only_violation'],
]) {
  test(`${label} cannot spend the retry for a failed peer`, () => {
    const { runId, relayDir, secondaryDir } = startPairedAttempt();
    writeRelayResult(relayDir, { status: 'failed', extra: { error: 'Service unavailable' } });
    const other = { relayDir: writeRelayResult(secondaryDir, report), exitCode: report.status === 'timeout' ? 1 : 0 };
    if (label === 'changed report') {
      other.resultAtExit = fs.readFileSync(path.join(other.relayDir, 'result.json'), 'utf8');
      writeRelayResult(other.relayDir, { doc: { ...report.doc, summary: 'Replacement' } });
    }
    const view = plan.reviewDoc(plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, other]));
    assert.equal(view.retryAvailable, true);
    assert.deepEqual(view.reviewerFailures.map(f => f.failureClass), ['service_error', diagnosis]);
    if (label === 'changed report') {
      assert.equal(view.failureDetails.stage, 'secondary-1');
      assert.match(view.warnings.join(' '), /remediate/i);
      assert.equal(fs.readFileSync(path.join(other.relayDir, 'result-at-exit.json'), 'utf8'), other.resultAtExit);
    } else assert.match(view.reviewerFailures[1].finalMessage, /quota reset/);
  });
}

test('broken relay artifacts preserve the reported violation and both reviewer durations', () => {
  const { runId, relayDir, secondaryDir: secondary } = startPairedAttempt();
  writeRelayResult(relayDir, { readOnlyViolation: true, extra: { eventsPath: relayDir } });
  writeRelayResult(secondary, {});
  fs.writeFileSync(path.join(secondary, 'result.json'), '{');
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, { relayDir: secondary, seconds: 3 }]);
  const at = run.rounds[0].attempts[0];
  assert.deepEqual(at.agents.map(a => [a.seconds, a.failureDetails.failureClass]), [[240, 'read_only_violation'], [3, 'internal']]);
  assert.equal(at.coverage, 'violation');
  assert.equal(at.seconds, 243);
});

test('fence-aware markers: examples inside backtick/tilde fences are ignored, duplicates and malformed blocks rejected, content after the block preserved', () => {
  const text = fs.readFileSync(path.join(FIX, 'plan-with-fences.md'), 'utf8');
  const none = common.splitPlan(text);
  assert.equal(none.error, null);
  assert.equal(none.block, null);
  const block = '<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\ngenerated\n<!-- debate-plan:end -->';
  const withBlock = `${text}\n${block}\n\nStep 3: appended after the generated block.\n`;
  const one = common.splitPlan(withBlock);
  assert.equal(one.error, null);
  assert.equal(one.block.runId, '11111111-1111-4111-8111-111111111111');
  assert.match(one.body, /Step 3: appended after the generated block/);
  assert.doesNotMatch(one.body, /^generated$/m);
  assert.match(common.splitPlan(`${withBlock}\n${block}\n`).error, /duplicate/);
  assert.match(common.splitPlan(`${text}\n<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\n`).error, /malformed/);
  assert.match(common.splitPlan(`${text}\n<!-- debate-plan:end -->\n`).error, /malformed/);
  const replaced = common.renderWithBlock(withBlock, one.block, '<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\nnew\n<!-- debate-plan:end -->\n');
  assert.match(replaced, /\nnew\n/);
  assert.match(replaced, /Step 3: appended/);
  assert.doesNotMatch(replaced, /\ngenerated\n/);
});

test('canonicalization ignores CRLF, trailing whitespace and trailing blank lines', () => {
  const a = common.splitPlan('# A\nline  \n\n\n');
  const b = common.splitPlan('# A\r\nline\r\n');
  assert.equal(a.digest, b.digest);
  assert.notEqual(a.digest, common.splitPlan('# A\nline changed\n').digest);
});

test('reviewer output validation: schema, ids, confidence, and contest coverage', () => {
  const ok = common.validatePlanReview(readFix('plan-review-round1.json'), { round: 1 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.doc.findings.map(f => f.id), ['F1', 'F2']);
  assert.match(ok.warnings[0], /dropped F3/);
  const dup = common.validatePlanReview(readFix('plan-review-round2-contest.json'), { round: 2, usedFindingIds: new Set(['F4']), priorContestIds: ['F2'] });
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(), /reuses id F4/);
  const missing = common.validatePlanReview(readFix('plan-review-round2.json'), { round: 2, priorContestIds: ['F1', 'F2'] });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(), /F1 was neither accepted nor contested/);
  // a stance on a confirmed (non-contestable) verdict is noise, not a bad review: dropped with a warning
  const extra = common.validatePlanReview(readFix('plan-review-round2.json'), { round: 2, usedFindingIds: new Set(['F1', 'F2']), priorContestIds: [] });
  assert.equal(extra.ok, true);
  assert.deepEqual(extra.doc.contests, []);
  assert.match(extra.warnings.join(), /contests\[0\] ignored: F2/);
  const badSchema = common.validatePlanReview({ ...readFix('plan-review-round1.json'), schema: 'x', plan_rating: 11 }, { round: 1 });
  assert.equal(badSchema.ok, false);
  assert.match(badSchema.errors.join(), /schema/);
  assert.match(badSchema.errors.join(), /plan_rating/);
});

test('verdict validation requires complete coverage and known ids', () => {
  const doc = readFix('verdict-round1.json');
  assert.equal(common.validateVerdictDoc(doc, { findingIds: ['F1', 'F2'], assumptionIds: new Set(['A1']) }).ok, true);
  const partial = common.validateVerdictDoc({ ...doc, verdicts: doc.verdicts.slice(0, 1) }, { findingIds: ['F1', 'F2'], assumptionIds: new Set(['A1']) });
  assert.match(partial.errors.join(), /F2 has no verdict/);
  const unknown = common.validateVerdictDoc(doc, { findingIds: ['F1', 'F2', 'F9'], contestedIds: ['F0'], assumptionIds: new Set() });
  assert.match(unknown.errors.join(), /F9 has no verdict/);
  assert.match(unknown.errors.join(), /contest on F0 has no ruling/);
  assert.match(unknown.errors.join(), /unknown assumption A1/);
});

// ---------- plan workflow ----------

test('plan workflow: review, verdict with change, second round with contests, rating stop, finish, cheap re-stamp, changed content rejected', () => {
  const planFile = path.join(SCRATCH, 'plan-a.md');
  fs.writeFileSync(planFile, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: planFile, origin: 'file' });
  common.updateSession(HOME, SEAT, SESSION, (s) => { s.generation = 3; s.planRuns.push(runId); return s; });
  let run = runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  assert.equal(run.status, 'awaiting_verdict');
  assert.deepEqual(run.rounds[0].review.findings.map(f => f.id), ['F1', 'F2']);
  assert.equal(run.rounds[0].attempts[0].usage.input, 1000);
  assert.equal(run.rounds[0].attempts[0].coverage, 'sandbox');
  assert.equal(run.rounds[0].attempts[0].warnings.some(w => /coverage unreported/.test(w)), false);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER), /is awaiting_verdict/);
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.rounds[0].next, 'continue');
  assert.equal(run.status, 'continue');
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_REVISED }), /is continue/);
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json')), /is continue/);
  run = runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2.json'));
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.rounds[1].review.contests[0].stance, 'accept');
  const compact = cli('plan', ['wait', '--run', runId, '--compact']).json;
  assert.deepEqual(compact.contests, run.rounds[1].review.contests);
  assert.deepEqual(compact.reviews[0].contests, run.rounds[1].review.reviews[0].contests);
  run = plan.applyVerdict(HOME, runId, 2, PLAN_REVISED, readFix('verdict-round2.json'));
  assert.equal(run.rounds[1].ratingValid, true);
  assert.equal(run.stopReason, 'rating');
  assert.equal(run.status, 'stopped');
  fs.writeFileSync(planFile, PLAN_REVISED);
  const finished = plan.finishPlan(HOME, runId);
  assert.equal(finished.outcome, 'completed');
  assert.equal(finished.unratedChanges, false);
  assert.equal(finished.receipt.generation, 3);
  const written = fs.readFileSync(planFile, 'utf8');
  assert.match(written, new RegExp(`<!-- debate-plan:begin run=${runId} sha=${finished.receipt.shortSha} -->`));
  assert.match(written, /<!-- debate-plan:end -->\s*$/);
  assert.match(written, /Applied F1: Added CRLF normalization/);
  assert.match(written, /Missed finding: Missing --help exit code/);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 3, planText: written }).ok, true);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: written }).ok, false);
  // cheap re-stamp after a new prompt generation: no reviewer call, firstFinishedAt retained
  common.updateSession(HOME, SEAT, SESSION, (s) => { s.generation = 4; return s; });
  const first = common.loadRun(HOME, runId).plan.firstFinishedAt;
  const restamp = plan.finishPlan(HOME, runId);
  assert.equal(restamp.restamp, true);
  assert.equal(restamp.receipt.generation, 4);
  assert.equal(restamp.receipt.firstFinishedAt, first);
  assert.equal(common.loadRun(HOME, runId).rounds.length, 2);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8') }).ok, true);
  assert.match(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8'), now: Date.now() + 25 * 3600 * 1000 }).reason, /24 hours/);
  fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace('Step 1: load files.', 'Step 1: load ALL files.'));
  assert.throws(() => plan.finishPlan(HOME, runId), /changed after finish/);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8') }).ok, false);
  const stats = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(stats.claims.confirmed, 1);
  assert.equal(stats.claims.discarded, 1);
  assert.equal(stats.claims.missed, 1);
  assert.equal(stats.assumptions.settledFromRepo, 1);
  assert.deepEqual(stats.ratings.plan.map(p => p.valid), [false, true]);
  const carried = fs.readFileSync(planFile, 'utf8');
  const nextId = newPlanRun({ sourcePath: planFile, origin: 'file' });
  runReviewRound(nextId, carried, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, nextId, 1, carried, readFix('verdict-round1-nochange.json'));
  const replaced = plan.finishPlan(HOME, nextId, { body: carried, sourcePath: planFile });
  assert.equal(common.splitPlan(replaced.finishedBody).block.runId, nextId);
  assert.equal((replaced.finishedBody.match(/<!-- debate-plan:begin/g) || []).length, 1);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, nextId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: replaced.finishedBody }).ok, true);
});

test('stop conditions: no changes stops, changed rating is invalid, round three stops even when changed, contests need rulings', () => {
  let runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  let run = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  assert.equal(run.stopReason, 'no_changes');
  assert.equal(run.rounds[0].ratingValid, true);
  // acceptance threshold: an unchanged plan rated 8 stops on rating; 7 stops only because nothing changed
  assert.equal(plan.ACCEPT_RATING, 8);
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 8 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json')).stopReason, 'rating');
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 7 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json')).stopReason, 'no_changes');
  // a declared change over unchanged text is a contradiction: rejected, the run stays awaiting_verdict
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 9 });
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1.json')), /plan text is unchanged/);
  const nochange = readFix('verdict-round1-nochange.json');
  // the real-session shape: a discard whose change field reads "None; ..." still declares a change
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...nochange, verdicts: nochange.verdicts.map((v, i) => i === 0 ? { ...v, change: 'None; the loader already normalizes CRLF' } : v) }), /plan text is unchanged/);
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...nochange, assumptions: [{ id: 'A1', resolution: 'kept_default', changed_plan: true }] }), /plan text is unchanged/);
  assert.equal(common.loadRun(HOME, runId).status, 'awaiting_verdict');
  // rating 9 with an applied change invalidates the rating and continues
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.status, 'continue');
  // contest round: ruling required, reverse counted; then round three stops regardless
  run = runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2-contest.json'));
  assert.throws(() => plan.applyVerdict(HOME, runId, 2, PLAN_REVISED, readFix('verdict-round2.json')), /invalid verdict/);
  run = plan.applyVerdict(HOME, runId, 2, `${PLAN_REVISED}\nround two: raised the log level\n`, readFix('verdict-round2-contest.json'));
  assert.equal(run.status, 'continue');
  run = runReviewRound(runId, `${PLAN_REVISED}\nround three text\n`, { ...readFix('plan-review-round2.json'), round: 3, contests: [{ id: 'F4', stance: 'accept', reason: 'fixed', evidence: 'x:1' }] });
  run = plan.applyVerdict(HOME, runId, 3, `${PLAN_REVISED}\nround three text, amended\n`, readFix('verdict-round2.json'));
  assert.equal(run.stopReason, 'round_limit');
  assert.equal(run.rounds[2].ratingValid, false);
  assert.throws(() => plan.startRound(HOME, runId, PLAN_BODY), /is stopped/);
  const finished = plan.finishPlan(HOME, runId, { body: `${PLAN_REVISED}\nround three text, amended, and more\n` });
  assert.equal(finished.unratedChanges, true);
  assert.match(finished.reviewSection, /Changes after the last review: yes/);
  assert.doesNotMatch(finished.reviewSection, /Next:|Review rating/);
  const row = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(row.claims.contested, 1);
  assert.equal(row.claims.reversed, 1);
});

test('agreed stop, plan: acceptable rating, no blocking finding and an explicit no_further_review flag stop after applied changes; negatives continue; round three still reports round_limit', () => {
  const round1 = readFix('plan-review-round1.json');
  const review = { ...round1, plan_rating: 8, findings: round1.findings.map(f => ({ ...f, severity: 'non-blocking' })) };
  const verdict = { ...readFix('verdict-round1.json'), missed: [], no_further_review: true };
  assert.equal(plan.stopDecision({ round: 1, rating: 8, ratingValid: false, changed: true, agreed: true }).stopReason, 'agreed');
  let runId = newPlanRun();
  let run = runReviewRound(runId, PLAN_BODY, review);
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, verdict);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'agreed');
  assert.equal(run.rounds[0].agreed, true);
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.rounds[0].verdict.no_further_review, true);
  const fin = plan.finishPlan(HOME, runId, { body: PLAN_REVISED });
  assert.equal(fin.outcome, 'completed');
  assert.equal(fin.stopReason, 'agreed');
  assert.equal(fin.unratedChanges, true);
  assert.doesNotMatch(fin.reviewSection, /stop reason:/);
  assert.doesNotMatch(fin.reviewSection, /Next:/);
  assert.match(fin.reviewSection, /Changes after the last review: yes/);
  const negatives = [
    ['blocking finding', { ...round1, plan_rating: 8 }, verdict],
    ['flag absent', review, { ...verdict, no_further_review: undefined }],
    ['missed carries a change', review, { ...verdict, missed: readFix('verdict-round1.json').missed }],
    ['rating 7', { ...review, plan_rating: 7 }, verdict],
  ];
  for (const [label, rv, vd] of negatives) {
    runId = newPlanRun();
    runReviewRound(runId, PLAN_BODY, rv);
    run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, vd);
    assert.equal(run.status, 'continue', label);
    assert.equal(run.rounds[0].agreed, false, label);
  }
  // unchanged text with the flag stops on rating, not agreed (run 623eb867 once its bogus change field is dropped)
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...review, plan_rating: 9 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...readFix('verdict-round1-nochange.json'), no_further_review: true }).stopReason, 'rating');
  // round three reports round_limit even when both sides agree
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, round1);
  plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2.json'));
  run = plan.applyVerdict(HOME, runId, 2, `${PLAN_REVISED}\nmore\n`, readFix('verdict-round2.json'));
  assert.equal(run.status, 'continue');
  runReviewRound(runId, `${PLAN_REVISED}\nmore\n`, { ...readFix('plan-review-round2.json'), round: 3, contests: [] });
  run = plan.applyVerdict(HOME, runId, 3, `${PLAN_REVISED}\nmore, and more\n`, { ...readFix('verdict-round2.json'), no_further_review: true });
  assert.equal(run.stopReason, 'round_limit');
  assert.equal(run.rounds[2].agreed, true);
  assert.match(common.validateVerdictDoc({ ...readFix('verdict-round2.json'), no_further_review: 'yes' }, { findingIds: [] }).errors.join(), /no_further_review must be a boolean/);
});

test('reviewer failure, single retry, stale attempt rejection, worker conflict, dead worker, failed-review warning receipt', () => {
  for (const status of ['new', 'preflight_failed']) {
    const id = newPlanRun();
    common.updateRun(HOME, id, r => { r.status = status; return r; });
    assert.throws(() => plan.finishPlan(HOME, id, { body: PLAN_BODY }), /finish requires a stopped review/);
    assert.equal(common.loadRun(HOME, id).plan.receipt, null);
  }
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  let loc = attemptRelayDir(runId);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER), /still running/);
  writeRelayResult(loc.relayDir, { status: 'failed', extra: { error: 'boom' } });
  let run = plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir, { exitCode: 1 });
  assert.equal(run.status, 'review_failed');
  assert.equal(run.rounds[0].attempts[0].failure, 'relay');
  assert.throws(() => plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir), /already failed/);
  plan.startAttempt(HOME, runId, REVIEWER, { retry: true });
  assert.throws(() => plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir), /stale update/);
  loc = attemptRelayDir(runId);
  assert.equal(loc.attempt, 2);
  // dead worker becomes failed through wait
  plan.setAttemptPid(HOME, runId, 1, 2, 2147483000);
  run = plan.waitForRun(HOME, runId, 100);
  assert.equal(run.rounds[0].attempts[1].failure, 'worker_died');
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /already used its single retry|no failed attempt/);
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_BODY }), /stop and ask the user/);
  const report = path.join(SCRATCH, 'self-review.md');
  fs.writeFileSync(report, 'Inspected the snapshot; independent review unavailable.');
  const finished = plan.finishPlan(HOME, runId, { body: PLAN_BODY, selfReview: report, reason: 'user authorized: do the review yourself' });
  assert.equal(finished.outcome, 'failed');
  assert.match(finished.reviewSection, /WARNING: this plan did not receive a successful review/);
  const generation = common.loadSession(HOME, SEAT, SESSION) ? common.loadSession(HOME, SEAT, SESSION).generation : 0;
  const check = plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation, planText: finished.finishedBody });
  assert.equal(check.ok, true);
  assert.match(check.warning, /outcome failed/);
  const legacy = common.loadRun(HOME, runId);
  delete legacy.selfReview;
  assert.equal(plan.checkReceipt(legacy, { seat: SEAT, sessionId: SESSION, generation, planText: finished.finishedBody }).ok, false);
  assert.equal(plan.finishPlan(HOME, runId).restamp, true);
});

test('self-review recording is idempotent: a finish that fails after recording is re-run without a duplicate recovery', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  failBothAttempts(runId);
  const report = path.join(SCRATCH, 'idempotent-self-review.md');
  fs.writeFileSync(report, 'Inspected the snapshot; independent review unavailable.');
  const opts = { selfReview: report, reason: 'user authorized: review it yourself' };
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_REVISED, ...opts }), /snapshot differs/);
  assert.equal(common.loadRun(HOME, runId).recoveries.length, 1);
  const fin = plan.finishPlan(HOME, runId, { body: PLAN_BODY, ...opts });
  assert.equal(fin.outcome, 'failed');
  assert.equal(common.loadRun(HOME, runId).recoveries.length, 1);
  assert.match(fin.reviewSection, /Self-review report:/);
});

test('rate-limited reviewer spends the automatic retry immediately: stopped, retry refused, warning names the reset hint, authorized resume allowed', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  const loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { status: 'failed', extra: { error: 'claude returned an error result (success)', finalMessage: "You've hit your usage limit. Resets at 3pm (UTC)" } });
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.equal(run.retryUsed, true);
  assert.equal(run.rounds[0].attempts.length, 1);
  assert.match(run.warnings.join(' '), /automatic retry skipped: reviewer is rate limited \([^)]*3pm/);
  assert.equal(plan.reviewDoc(run).retryAvailable, false);
  assert.equal(plan.reviewDoc(run).needsUserDecision, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /no failed attempt to retry/);
  assert.equal(cli('plan', ['review', '--run', runId, '--retry']).status, 2);
  plan.startAttempt(HOME, runId, REVIEWER, { resume: { seat: SEAT, session: SESSION, reason: 'user authorized: try again after the reset' } });
  assert.equal(common.loadRun(HOME, runId).rounds[0].attempts.length, 2);
  // the code side shares the policy
  const repo = makeRepo();
  const b = cli('code', ['begin', '--seat', 'codex', '--session', 'rate-code', '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c\n');
  commitAll(repo, 'feat: c');
  startCodeRoundAndAttempt(b.runId);
  const at = common.loadRun(HOME, b.runId).rounds[0].attempts[0];
  const dir = path.join(common.runDir(HOME, b.runId), at.dir, 'backend');
  writeRelayResult(path.join(dir, 'debate'), { status: 'failed', extra: { error: 'claude returned an error result (success)', finalMessage: 'Rate limit exceeded; resets tomorrow' } });
  const failed = code.ingestCodeReview(HOME, b.runId, 1, 1, dir, { exitCode: 0 });
  assert.equal(failed.status, 'stopped');
  assert.equal(failed.retryUsed, true);
  assert.match(failed.warnings.join(' '), /rate limited \([^)]*tomorrow/);
  assert.throws(() => code.startCodeAttempt(HOME, b.runId, { retry: true }), /retry|no failed attempt/);
});

test('tripwire coverage: violations reject, Codex uses sandbox, other missing reports warn; bad JSON and nonzero exits fail', () => {
  const cases = [[true, 'failed', /read-only violation/], [false, 'completed', null], [null, 'completed', null], [undefined, 'completed', null]];
  for (const [violation, expected, note] of cases) {
    const runId = newPlanRun();
    const run = runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'), { readOnlyViolation: violation });
    const attempt = run.rounds[0].attempts[0];
    assert.equal(attempt.status, expected, String(violation));
    if (note) assert.match([attempt.error, ...attempt.warnings].join(' '), note);
    if (violation == null) {
      assert.equal(attempt.coverage, 'sandbox');
      assert.equal(attempt.warnings.some(w => /coverage/.test(w)), false);
      for (const implementer of ['claude', 'opencode']) {
        const other = newPlanRun();
        plan.startRound(HOME, other, PLAN_BODY);
        plan.startAttempt(HOME, other, { ...REVIEWER, implementer });
        const loc = attemptRelayDir(other);
        writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json'), readOnlyViolation: violation });
        const at = plan.ingestPlanReview(HOME, other, 1, 1, loc.relayDir, { exitCode: 0 }).rounds[0].attempts[0];
        assert.equal(at.status, 'completed');
        assert.match(at.warnings.join(' '), violation === null ? /incomplete/ : /unreported/);
      }
    }
  }
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  const { relayDir } = attemptRelayDir(runId);
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(path.join(relayDir, 'result.json'), JSON.stringify({ status: 'completed', finalMessage: 'no json here' }));
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, relayDir, { exitCode: 0 });
  assert.equal(run.rounds[0].attempts[0].failure, 'bad_output');
  assert.equal(run.rounds[0].attempts[0].failureDetails.finalMessage, 'no json here');
  const nonzero = newPlanRun();
  plan.startRound(HOME, nonzero, PLAN_BODY);
  plan.startAttempt(HOME, nonzero, REVIEWER);
  const loc = attemptRelayDir(nonzero);
  writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json') });
  const failed = plan.ingestPlanReview(HOME, nonzero, 1, 1, loc.relayDir, { exitCode: 7 });
  assert.equal(failed.status, 'review_failed');
  assert.equal(failed.rounds[0].review, null);
  assert.match(failed.rounds[0].attempts[0].error, /exited 7/);
});

test('CLI: detached review persists stdin input before the worker starts, wait observes the unavailable relay, retry is allowed once', () => {
  const started = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'sess-cli-1', '--cwd', SCRATCH, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.json.status, 'running', JSON.stringify(started.json));
  const runId = started.json.runId;
  assert.equal(common.loadRun(HOME, runId).repoHead, null);
  assert.equal(fs.readFileSync(path.join(HOME, 'runs', runId, 'plan-input.md'), 'utf8'), PLAN_BODY);
  assert.equal(fs.readFileSync(path.join(HOME, 'runs', runId, 'round-1', 'plan.md'), 'utf8'), PLAN_BODY);
  const waited = settledPlan(runId);
  assert.equal(waited.status, 'failed', JSON.stringify(waited));
  assert.match(waited.error, /unavailable|relay/);
  assert.equal(waited.retryAvailable, true);
  const conflict = cli('plan', ['review', '--run', runId, '--plan', '-'], { input: PLAN_BODY });
  assert.equal(conflict.status, 2);
  const retry = cli('plan', ['review', '--run', runId, '--retry']);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.json.attempt, 2);
  assert.equal(retry.json.status, 'failed');
  assert.equal(retry.json.runStatus, 'stopped');
  const again = cli('plan', ['review', '--run', runId, '--retry']);
  const unauthorized = cli('plan', ['resume', '--run', runId, '--seat', 'claude', '--session', 'sess-cli-1']);
  assert.equal(unauthorized.status, 2);
  const resumed = cli('plan', ['resume', '--run', runId, '--seat', 'claude', '--session', 'sess-cli-1', '--reason', 'user authorized: retry the original reviewer']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.json.attempt, 3);
  assert.equal(resumed.json.needsUserDecision, true);
  assert.equal(resumed.json.retryAvailable, false);
  assert.equal(resumed.json.failureDetails.failureClass, 'cli_unavailable');
  assert.equal(again.status, 2);
  const stats = cli('plan', ['stats', '--kind', 'plan']);
  assert.equal(stats.status, 0);
  assert.equal(typeof stats.json.summary.runs, 'number');
});

test('CLI: a plan records the commit its Round 1 attempt reads, after a failed preflight and after a retry', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const noLanes = fs.mkdtempSync(path.join(SCRATCH, 'no-lanes-'));
  const failed = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'repo-head-preflight', '--cwd', repo, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY, env: { XDG_CONFIG_HOME: noLanes } });
  assert.equal(failed.json?.status, 'preflight_failed', failed.stdout + failed.stderr);
  const runId = failed.json.runId;
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, null);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / max(len(items), 1)\n');
  gitc(repo, 'commit', '-q', '-am', 'fix: guard empty input');
  const started = cli('plan', ['review', '--run', runId, '--plan', '-', '--detach'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, gitc(repo, 'rev-parse', 'HEAD'));
  assert.equal(settledPlan(runId).status, 'failed', 'the test relay is unavailable, so the first attempt fails');
  // The retry reads a newer commit; the accepted review's attempt decides repoHead.
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  gitc(repo, 'commit', '-q', '-am', 'fix: return zero for empty input');
  const retried = cli('plan', ['review', '--run', runId, '--retry']);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, gitc(repo, 'rev-parse', 'HEAD'));
});

test('CLI: retrying a plan attempt after its checkout was removed does not leave a running attempt without a worker', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const head = gitc(repo, 'rev-parse', 'HEAD');
  const started = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'repo-head-removed', '--cwd', repo, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  const runId = started.json.runId;
  assert.equal(common.loadRun(HOME, runId).repoHead, head);
  assert.equal(settledPlan(runId).status, 'failed');
  fs.rmSync(repo, { recursive: true, force: true });
  const retried = cli('plan', ['review', '--run', runId, '--retry']);
  const run = common.readJson(path.join(HOME, 'runs', runId, 'run.json'));
  assert.notEqual(run.status, 'running', retried.stdout + retried.stderr);
  assert.equal(run.repoHead, head, 'an unreadable checkout keeps the commit the earlier attempt read');
});

test('CLI: usage errors exit 2 with JSON; unknown run rejected; path traversal rejected', () => {
  assert.equal(cli('plan', ['review', '--new']).status, 2);
  assert.equal(cli('plan', ['wait', '--run', '../../etc']).status, 2);
  assert.equal(cli('code', ['finish', '--run', '11111111-1111-4111-8111-111111111111']).status, 2);
  const bad = cli('code', ['begin', '--seat', 'elsewhere', '--session', 's', '--cwd', SCRATCH]);
  assert.equal(bad.status, 2);
  assert.equal(bad.json.error.code, 'usage');
});

test('an agent without its own seat reviews plans and code as `other`, with a session ID it makes up', () => {
  const repo = makeRepo();
  assert.match(JSON.stringify(cli('code', ['begin', '--seat', 'other', '--cwd', repo]).json), /--session is required/);
  const begun = cli('code', ['begin', '--seat', 'other', '--session', 'my-task-1', '--cwd', repo]).json;
  assert.equal(begun.status, 'awaiting_commit', JSON.stringify(begun));
  assert.equal(plan.planPreflight('other', repo).ok, true);
});
