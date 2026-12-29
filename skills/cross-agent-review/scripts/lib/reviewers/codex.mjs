// codex.mjs — native read-only Codex CLI reviewer runner (`codex exec -s read-only`).
// Node built-ins only (Node 18+, macOS/Linux).
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import {
  RESULT_SCHEMA, VERSION_PROBE_TIMEOUT_MS,
  SAFE_SHELL_MODEL, SAFE_SESSION, BARE_TOKEN,
  reviewerTimeout, reviewerBrief, initRun, reviewerExitCode, probeFailure,
  writeJsonAtomic, readStderrTail, gitTouchedFiles,
  probeVersionAsync, parseExtraArgs, runChildProcess,
} from '../runner.mjs';
import { withCliDefaults } from '../cli-defaults.mjs';

function extractThreadId(event) {
  return (
    event.thread_id
    ?? event.threadId
    ?? (event.thread && (event.thread.thread_id ?? event.thread.id))
    ?? null
  );
}

function recordEventLine(eventsPath, line) {
  fs.appendFileSync(eventsPath, `${line}\n`, 'utf8');
  try {
    return extractThreadId(JSON.parse(line));
  } catch {
    return null;
  }
}

export function buildCodexArgv({ model, effort, session, skipGitRepoCheck, finalPath, web = 'off' }) {
  const argv = ['exec', '--ignore-user-config'];
  const resuming = Boolean(session);
  // Codex accepts shared exec options (-s) before `resume`; all `-c` overrides MUST follow `resume`.
  if (resuming) argv.push('-s', 'read-only', 'resume', session);
  argv.push('--json', '-o', finalPath);
  if (!resuming) argv.push('-s', 'read-only');
  if (model) argv.push('-m', model);
  if (effort) argv.push('-c', `model_reasoning_effort=${effort}`);
  argv.push('-c', 'project_doc_max_bytes=0');
  // Codex answers from a cached index by default; 'search' pins that, so a page is never requested from its own site.
  if (web !== 'full') argv.push('-c', `web_search=${web === 'off' ? 'disabled' : 'cached'}`);
  if (skipGitRepoCheck) argv.push('--skip-git-repo-check');
  argv.push('-');
  return argv;
}

export async function runCodex({
  dials = {},
  briefPath,
  brief,
  cwd,
  outDir,
  timeout = null,
  extraArgs = [],
  web = 'off',
  env = process.env,
  userEnv = env,
  inheritStderr = false,
}) {
  const started = Date.now();
  const startedAt = new Date().toISOString();
  const extra = parseExtraArgs(extraArgs);
  let { model = null, effort = null } = dials;
  let cliDefaults;
  const session = extra.session;
  const skipGitRepoCheck = extra.skipGitRepoCheck;

  if (model !== null && !SAFE_SHELL_MODEL.test(model)) {
    throw new Error('--model contains unsupported characters (allowed: letters, digits, . _ : / -)');
  }
  if (effort !== null && !BARE_TOKEN.test(effort)) {
    throw new Error(`invalid --effort "${effort}" (expected a non-empty bare token)`);
  }
  if (session !== null && !SAFE_SESSION.test(session)) {
    throw new Error('--session must be a shell-safe thread id (letters, digits, . _ : -)');
  }
  const timeoutMs = reviewerTimeout(timeout);

  const briefText = reviewerBrief(brief, briefPath);

  const run = initRun(outDir, startedAt, briefText);

  const probeTimeoutMs = timeoutMs === null ? VERSION_PROBE_TIMEOUT_MS : Math.min(timeoutMs, VERSION_PROBE_TIMEOUT_MS);
  const probe = await probeVersionAsync('codex', probeTimeoutMs, env);

  const writeResult = (extraFields) => {
    const doc = {
      schema: RESULT_SCHEMA,
      lane: null,
      laneSource: null,
      workdir: cwd,
      sandbox: 'read-only',
      model,
      effort,
      cliDefaults,
      subagentModel: null,
      subagentEffort: null,
      webSearch: web,
      networkAccess: false,
      resumeLast: false,
      session,
      cleanEnv: false,
      ignoreUserConfig: true,
      noProjectDoc: true,
      keepEnv: [],
      codexVersion: probe.version,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      briefPath: run.briefPath,
      eventsPath: run.eventsPath,
      finalPath: fs.existsSync(run.finalPath) ? run.finalPath : null,
      stderrPath: run.stderrPath,
      ...extraFields,
    };
    writeJsonAtomic(run.resultPath, doc);
    return doc;
  };

  if (!probe.version) {
    return probeFailure({
      label: 'Codex', hint: 'Install it (npm i -g @openai/codex) and run `codex login`.',
      fields: { threadId: null }, probe, probeTimeoutMs, cwd, run, started, writeResult, inheritStderr,
    });
  }

  ({ cliDefaults, dials: { model = null, effort = null } } = await withCliDefaults('codex', dials, { env: userEnv, inheritStderr }));
  const argv = buildCodexArgv({ model, effort, session, skipGitRepoCheck, finalPath: run.finalPath, web });
  let threadId = null;
  let stdoutBuf = '';
  const stdoutDecoder = new StringDecoder('utf8');

  const outcome = await runChildProcess({
    binary: 'codex',
    argv,
    cwd,
    env,
    brief: briefText,
    timeoutMs,
    stderrPath: run.stderrPath,
    inheritStderr,
    onStdoutChunk(chunk) {
      stdoutBuf += stdoutDecoder.write(chunk);
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line.trim()) continue;
        const tid = recordEventLine(run.eventsPath, line);
        if (tid) threadId = tid;
      }
    },
    onAbortBuild(sig, exitCode) {
      const finalMessage = fs.existsSync(run.finalPath) ? fs.readFileSync(run.finalPath, 'utf8').trim() : '';
      writeResult({
        status: 'aborted',
        exitCode,
        signal: sig,
        threadId,
        finalMessage,
        touchedFiles: gitTouchedFiles(cwd),
        stderrTail: readStderrTail(run.stderrPath),
        error: `the relay was killed by ${sig}; codex was terminated with it — inspect the working tree before re-dispatching`,
      });
    },
    onErrorBuild(err) {
      const result = writeResult({
        status: 'failed',
        exitCode: 1,
        signal: null,
        threadId,
        finalMessage: '',
        touchedFiles: gitTouchedFiles(cwd),
        stderrTail: readStderrTail(run.stderrPath),
        error: String(err?.message ?? err),
      });
      return { exitCode: 1, signal: null, stderrTail: result.stderrTail.join('\n'), result };
    },
    onCloseBuild({ code, signal, watchdogFired }) {
      const rem = stdoutBuf + stdoutDecoder.end();
      if (rem.trim()) {
        const tid = recordEventLine(run.eventsPath, rem);
        if (tid) threadId = tid;
      }
      const finalMessage = fs.existsSync(run.finalPath) ? fs.readFileSync(run.finalPath, 'utf8').trim() : '';
      const succeeded = code === 0 && !watchdogFired;
      const exitCode = reviewerExitCode(code, signal, succeeded);
      const tail = succeeded ? [] : readStderrTail(run.stderrPath);
      const result = writeResult({
        status: succeeded ? 'completed' : (watchdogFired ? 'timeout' : 'failed'),
        exitCode,
        signal,
        threadId,
        finalMessage,
        touchedFiles: gitTouchedFiles(cwd),
        ...(succeeded ? {} : { stderrTail: tail }),
        ...(watchdogFired ? { error: `codex did not finish within --timeout ${timeout}; killed by the relay watchdog` } : {}),
      });
      return { exitCode, signal, stderrTail: tail.join('\n'), result };
    },
  });

  return { ...outcome, seconds: Math.round((Date.now() - started) / 1000) };
}
