import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cliDefaults, withCliDefaults } from '../skills/cross-agent-review/scripts/lib/cli-defaults.mjs';
import { runRelayAsync } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { modelIdentity } from '../skills/cross-agent-review/scripts/lib/recovery.mjs';
import { makeFakeBin } from './helpers/fake-cli.mjs';
import { makeRepo, makeTmp } from './helpers/repo.mjs';

/** Codex and Antigravity stand-ins that answer from the settings in the caller's HOME and log how a review was started. */
const CODEX = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('codex-cli 0.180.0'); process.exit(0); }
if (argv[0] === 'app-server') {
  fs.appendFileSync(process.env.CALLS, 'app-server ' + process.cwd() + '\\n');
  if (process.env.OLD_CODEX) process.exit(2);
  let config = {}; try { config = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.codex', 'config.json'))); } catch {}
  require('readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    if (method === 'config/read') console.log(JSON.stringify(params.cwd ? { id, error: { message: 'project settings asked for' } } : { id, result: { config } }));
  });
} else {
  fs.appendFileSync(process.env.CALLS, 'review ' + JSON.stringify(argv) + '\\n');
  process.stdin.resume().on('end', () => { fs.writeFileSync(argv[argv.indexOf('-o') + 1], 'ok'); });
}
`;
const AGY = `#!/usr/bin/env node
const fs = require('fs'), argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('1.6.4'); process.exit(0); }
if (argv.includes('/model')) {
  fs.appendFileSync(process.env.CALLS, 'model ' + process.cwd() + ' ' + (process.env.ANTIGRAVITY_SESSION ?? 'own') + '\\n');
  process.stdin.resume().on('end', () => console.log(process.env.AGY_MODEL ? JSON.stringify({ status: 'SUCCESS', command: { name: 'model', data: JSON.parse(process.env.AGY_MODEL) } }) : 'not json'));
} else {
  fs.appendFileSync(process.env.CALLS, 'review ' + JSON.stringify(argv) + '\\n');
  process.stdin.resume().on('end', () => console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'c1', response: 'ok' } })));
}
`;

function setup(t, config = null) {
  const dir = makeTmp('debate-cli-defaults-'), home = path.join(dir, 'home'), calls = path.join(dir, 'calls');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  if (config) fs.writeFileSync(path.join(home, '.codex', 'config.json'), JSON.stringify(config));
  const repo = makeRepo(path.join(dir, 'repo'));
  const bin = makeFakeBin(dir, { codex: CODEX, agy: AGY });
  const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: `${bin}${path.delimiter}/usr/bin:/bin`, CALLS: calls };
  const review = async (implementer, dials = {}, extra = {}, saved = null) => {
    if (saved) fs.writeFileSync(path.join(home, '.codex', 'config.json'), JSON.stringify(saved));
    const outDir = path.join(dir, 'out');
    const run = await runRelayAsync({ implementer, dials, brief: 'Review this.', cwd: repo, outDir, timeout: '30s', env: { ...env, ...extra } });
    const argv = JSON.parse(fs.readFileSync(calls, 'utf8').split('\n').findLast(line => line.startsWith('review ')).slice(7));
    return { argv, outDir, result: run.result, log: fs.readFileSync(calls, 'utf8') };
  };
  return { repo, env, review };
}
const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
const effortOf = argv => argv.find(arg => arg.startsWith('model_reasoning_effort='))?.split('=')[1] ?? null;

test('a Codex reviewer without a model or effort uses the ones saved in Codex', async (t) => {
  const { review } = setup(t, { model: 'gpt-6.2-sol', model_reasoning_effort: 'high' });
  for (const [dials, model, effort] of [
    [{}, 'gpt-6.2-sol', 'high'],
    [{ model: 'gpt-6.3-astra' }, 'gpt-6.3-astra', 'high'],
    [{ effort: 'low' }, 'gpt-6.2-sol', 'low'],
  ]) {
    const { argv, result } = await review('codex', dials);
    assert.deepEqual([flag(argv, '-m'), effortOf(argv)], [model, effort], JSON.stringify(dials));
    assert.deepEqual([result.model, result.effort], [model, effort], 'and the result names them');
    assert.ok(argv.includes('--ignore-user-config'), 'the rest of the Codex settings stay out');
  }
});

test('Codex is not asked when both are set, and keeps its own choice for what it has no saved value for', async (t) => {
  const { review } = setup(t, { model: null, model_reasoning_effort: null });
  const set = await review('codex', { model: 'gpt-6.3-astra', effort: 'high' });
  assert.doesNotMatch(set.log, /app-server/);
  const { argv, result } = await review('codex');
  assert.deepEqual([flag(argv, '-m'), effortOf(argv), result.status], [null, null, 'completed']);
});

test('a model that only a custom Codex provider has is not passed on, since reviewers do not load that provider', async (t) => {
  const { review } = setup(t, { model: 'my-deployment', model_reasoning_effort: 'high', model_provider: 'azure' });
  assert.equal(flag((await review('codex')).argv, '-m'), null);
});

test('only an Antigravity name includes an effort, so a Codex model that ends in one keeps its name', async (t) => {
  const { review } = setup(t, { model: 'my-model-high' });
  const { argv } = await review('codex', { effort: 'low' });
  assert.deepEqual([flag(argv, '-m'), effortOf(argv)], ['my-model-high', 'low']);
});

test('an Antigravity reviewer without a model uses the one saved with /model', async (t) => {
  const { review } = setup(t);
  const saved = { AGY_MODEL: JSON.stringify({ id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)', effort: 'low' }) };
  for (const [dials, model, effort] of [
    [{}, 'gemini-4-carbon-low', null],
    [{ effort: 'high' }, 'gemini-4-carbon', 'high'],
    [{ model: 'gemini-4-neon' }, 'gemini-4-neon', null],
  ]) {
    const { argv } = await review('agy', dials, saved);
    assert.deepEqual([flag(argv, '--model'), flag(argv, '--effort')], [model, effort], JSON.stringify(dials));
  }
});

test('the settings are read outside the reviewed repository, whose own hooks and settings must not run', async (t) => {
  const { review, repo } = setup(t, { model: 'gpt-6.2-sol' });
  for (const cli of ['codex', 'agy']) {
    const { log } = await review(cli, {}, { AGY_MODEL: '{"id":"gemini-4-neon-high"}', ANTIGRAVITY_SESSION: 'host' });
    const asked = log.split('\n').filter(line => /^(app-server|model) /.test(line)).at(-1);
    assert.ok(asked && !asked.includes(repo), asked);
    if (cli === 'agy') assert.match(asked, / own$/, 'and apart from the host session');
  }
});

test('when a CLI cannot say what its default is, the review still runs and the result says so', async (t) => {
  const { review, env } = setup(t);
  for (const [cli, extra] of [['codex', { OLD_CODEX: '1' }], ['agy', {}]]) {
    const { result } = await review(cli, {}, extra);
    assert.deepEqual([result.status, result.model, result.cliDefaults], ['completed', null, null], cli);
    assert.equal(await cliDefaults(cli, { env: { ...env, ...extra } }), null, cli);
  }
  for (const model of ['--yolo', 'two words', 5]) {
    const { argv, result } = await review('codex', {}, {}, { model });
    assert.deepEqual([flag(argv, '-m'), result.cliDefaults], [null, null], `${model} is not a model name`);
  }
});

test('Claude Code reports what a new session starts with, which is your choice before the provider default', async () => {
  const { EventEmitter } = await import('node:events');
  const ask = async applied => {
    const child = new EventEmitter(), sent = [];
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.kill = () => {};
    child.stdin = { write(line) {
      const { request_id, request } = JSON.parse(line); sent.push(request.subtype);
      const response = request.subtype === 'get_settings' ? (applied ? { subtype: 'success', request_id, response: { applied } } : { subtype: 'error', request_id }) : { subtype: 'success', request_id, response: {} };
      setImmediate(() => child.stdout.emit('data', `${JSON.stringify({ type: 'control_response', response })}\n`));
    } };
    return { saved: await cliDefaults('claude', { spawnImpl: () => child }), sent };
  };
  assert.deepEqual(await ask({ model: 'claude-opus-5-6', effort: 'xhigh', ultracode: false }), { saved: { model: 'claude-opus-5-6', effort: 'xhigh' }, sent: ['initialize', 'get_settings'] });
  for (const model of ['claude-opus-5-6[1m]', 'claude-opus-5-6@20261101']) assert.deepEqual((await ask({ model, effort: 'high' })).saved, { model, effort: 'high' });
  assert.equal((await ask(null)).saved, null, 'an older version does not know the question');
});

test('Claude Code and OpenCode reviewers start without a question: one loads your settings itself, the other always needs a model', async () => {
  for (const cli of ['claude', 'opencode']) {
    assert.deepEqual(await withCliDefaults(cli, { effort: 'high' }, { spawnImpl: assert.fail, execImpl: assert.fail }), { dials: { effort: 'high' } });
  }
});

test('a plan reviewer keeps its session in the next round, which compares the configured model, not the one read from the CLI', async (t) => {
  const { review } = setup(t, { model: 'gpt-6.2-sol' });
  const read = await review('codex');
  assert.equal(modelIdentity(read.outDir, null, read.result).requestedModel, null);
  const set = await review('codex', { model: 'gpt-6.3-astra' });
  assert.equal(modelIdentity(set.outDir, 'gpt-6.3-astra', set.result).requestedModel, 'gpt-6.3-astra');
});
