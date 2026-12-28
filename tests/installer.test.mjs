import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parse } from '@rainbowatcher/toml-edit-js';
import { install, uninstall, prepareInstall, prepareUninstall, applyInstall, mergeCodex, unmergeCodex } from '../bin/cross-agent-review.mjs';
import { applyReviewerPairs, hookEntries, chooseReviewers, defaultReviewers, proposeDefaultConfig, reviewerWarnings } from '../skills/cross-agent-review/scripts/setup.mjs';
import { markReviewing, shellQuote, resetOpencodeMajor } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { materializeConfig } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { makeFakeBin } from './helpers/fake-cli.mjs';
import { git, makeTmp } from './helpers/repo.mjs';

const originalEnv = { ...process.env };
const [scriptTool, sttyTool, catTool] = ['script', 'stty', 'cat'].map(tool => spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim());
const nativeCfg = {
  version: 'cross-agent-review.config.v1',
  lead: { cli: 'claude' },
  challenger: { cli: 'codex' },
  lanes: { docs: { cli: 'claude', model: 'sonnet' } },
};
let home, target, config, settings, hooks, toml;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const CANCEL = Symbol('cancel');
/**
 * A scripted installer: `keys` answer its question, `answers` its other prompts. Any prompt left without an answer fails,
 * except the reviewer choice after `c`. The question for the number of reviewers gets `mode`. Keeps the notes by title and
 * in order, which keys each question offered, and what the mode question preselected.
 */
function wizard(keys, { mode = 'pair', ...answers } = {}) {
  const ui = {
    notes: {}, shown: [], offered: [], modes: [], intro() {}, outro() {}, log: { info() {} }, isCancel: value => value === CANCEL,
    note: (text, title) => { ui.notes[title] = text; ui.shown.push(text); }, cancel: message => assert.fail(message),
    key: async question => { ui.offered.push(question.keys); return keys.shift() ?? assert.fail('the question came back once too often'); },
    select: keys.includes('c') ? async () => 'default' : async ({ message }) => assert.fail(message), ...answers,
  };
  return { ...ui, select: withMode(ui.select, mode, ui.modes) };
}
/** Answers the question for the number of reviewers with `mode`, and passes every other one on. */
const withMode = (select, mode, asked = []) => async (options) => {
  if (options.message !== 'How many reviewers should check your work?') return select(options);
  asked.push(options.initialValue);
  return mode;
};
/** Puts these programs on the installer's PATH. */
const addClis = scripts => makeFakeBin(home, scripts);
const removeClis = (...names) => { for (const name of names) fs.rmSync(path.join(home, 'bin', name)); };
const plan = (extra = {}) => prepareInstall({ hosts: ['claude', 'codex'], config: nativeCfg, cwd: home, ...extra });

beforeEach(() => {
  home = makeTmp('cross-agent-review-installer-');
  const stub = '#!/bin/sh\ncase "$*" in app-server*|*--no-session-persistence*) ;; *) printf called > "$HOME/cli-called" ;; esac\nexit 99\n';
  addClis({ claude: stub, codex: stub });
  for (const key of Object.keys(process.env)) if (/^(GIT_|DEBATE|DELEGATE_|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    XDG_CONFIG_HOME: path.join(home, '.config'), DEBATE_HOME: path.join(home, 'state'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: path.join(home, 'bin'),
  });
  resetOpencodeMajor();
  target = path.join(home, '.agents/skills/cross-agent-review');
  config = path.join(home, '.config/cross-agent-review/config.json');
  settings = path.join(home, '.claude/settings.json'); hooks = path.join(home, '.codex/hooks.json');
  toml = path.join(home, '.codex/config.toml');
});
afterEach(() => {
  assert.equal(fs.existsSync(path.join(home, 'cli-called')), false, 'installer must not call reviewer CLIs');
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a first installation asks for the number of reviewers, then one question, and quitting at either leaves the fresh home untouched', async () => {
  let cancelled = '';
  assert.equal(await install(wizard([], { mode: CANCEL, cancel: message => { cancelled = message; } }), home), 0);
  assert.match(cancelled, /Cancelled/);
  assert.deepEqual(fs.readdirSync(home), ['bin']);
  const ui = wizard([CANCEL], { cancel: message => { cancelled = message; } });
  assert.equal(await install(ui, home), 0);
  assert.deepEqual([ui.modes, ui.offered], [['pair'], [['enter', 'c', 'd']]], 'two reviewers are preselected');
  assert.match(ui.shown[0], /^Your agents {3}Claude Code, Codex\nLead {10}Claude Code, its default model\nChallenger {4}Codex, its default model$/m);
  assert.match(ui.shown[0], /use your Claude Code and Codex quota\.\nStop them in one project with: npx --yes cross-agent-review off/);
  assert.match(cancelled, /Cancelled/);
  assert.deepEqual(fs.readdirSync(home), ['bin']);
});

test('one reviewer is one that the user does not code with, and the summary says when an agent reviews its own work', async () => {
  for (const [agent, reviewer, own] of [['claude', 'codex', 'Codex'], ['codex', 'claude', 'Claude Code']]) {
    fs.rmSync(config, { force: true });
    let asked;
    const ui = wizard(['enter'], { mode: 'single', select: async (options) => { asked = options; return agent; } });
    assert.equal(await install(ui, home), 0);
    assert.match(asked.message, /^Which agent do you code with most\?/);
    assert.deepEqual([asked.initialValue, asked.options.map(option => option.label)], ['claude', ['Claude Code', 'Codex']]);
    assert.deepEqual(json(config), { version: nativeCfg.version, lead: { cli: reviewer }, mode: 'single' });
    assert.match(ui.shown[0], new RegExp(`^Reviewer {6}${own}, its default model$`, 'm'));
    assert.doesNotMatch(ui.shown[0], /Lead|Challenger|same model/);
    assert.match(ui.shown[0], new RegExp(`use your ${own} quota`));
    assert.match(ui.shown[0], new RegExp(`When you work in ${own}, it reviews its own work, in a separate session\\.`));
    // Undo the installation, so that the next one asks again.
    for (const dir of ['.agents', '.claude', '.codex', 'state']) fs.rmSync(path.join(home, dir), { recursive: true, force: true });
  }
  assert.match(reviewerWarnings({ mode: 'single', lanes: { 'review-main': { implementer: 'native', provider: 'other' } } }, ['other'])[0], /^When you work in another agent, it reviews its own work/);
  removeClis('codex');
  const alone = wizard(['enter'], { mode: 'single' });
  fs.rmSync(config);
  assert.equal(await install(alone, home), 0, 'with one reviewer CLI there is nothing to ask');
  assert.deepEqual(json(config).lead, { cli: 'claude' });
});

test('a third CLI becomes the judge; without one, setup asks for a judge that is another model', async () => {
  addClis({ agy: '#!/bin/sh\n' });
  let ui = wizard(['enter'], { mode: 'judge' });
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(json(config), { version: nativeCfg.version, lead: { cli: 'claude' }, challenger: { cli: 'codex' }, judge: { cli: 'agy' } });
  assert.match(ui.shown[0], /^Lead {10}Claude Code, .*\nChallenger {4}Codex, .*\nJudge {9}Antigravity, its default model$/m);
  assert.match(ui.shown[0], /use your Claude Code, Codex, and Antigravity quota/);

  removeClis('agy'); fs.rmSync(config);
  const asked = [];
  ui = wizard(['enter'], {
    mode: 'judge',
    select: async (options) => { asked.push(options); return options.message.includes('which CLI') ? 'claude' : 'other'; },
    text: async ({ message, validate }) => { if (!message.includes('model')) return ''; assert.equal(validate('opus'), undefined); return 'opus'; },
  });
  assert.equal(await install(ui, home), 0);
  assert.match(asked[0].message, /^Judge: which CLI\? A third model works best here\./);
  assert.match(asked[1].message, /^Judge model\. Another reviewer uses Claude Code's default model, which could be one of these$/);
  assert.ok(!asked[1].options.some(option => option.value === 'default'), 'the default would be the model the Lead uses');
  assert.deepEqual(json(config).judge, { cli: 'claude', model: 'opus' });
  assert.match(ui.shown[0], /^Judge {9}Claude Code, opus$/m);
});

test('the questions for another choice start from the current mode and keep the reviewers it does not use', async () => {
  const judge = { cli: 'claude', model: 'opus' };
  const choose = (current, mode, ...choices) => {
    const asked = [], taken = [];
    const text = async ({ message, validate }) => { if (message.includes('model')) taken.push(validate('sonnet'), validate('default')); return message.includes('model') ? 'haiku' : ''; };
    return chooseReviewers({ isCancel: () => false, select: withMode(async () => choices.shift(), mode, asked), text }, { available: ['claude', 'codex'], current, agents: ['claude'] })
      .then(chosen => ({ chosen, asked, taken }));
  };
  const saved = { ...nativeCfg, judge };
  assert.deepEqual(await choose(saved, 'judge', 'default'), { chosen: saved, asked: ['judge'], taken: [] });
  assert.deepEqual((await choose(saved, 'single', 'default')).chosen, { ...saved, mode: 'single' });
  assert.deepEqual((await choose(saved, 'single', 'custom', 'codex', 'default', 'same')).chosen, { ...saved, lead: { cli: 'codex' }, mode: 'single' });
  const custom = await choose({ ...nativeCfg, mode: 'single', lanes: { 'review-final': judge } }, 'judge',
    'custom', 'claude', 'sonnet', 'codex', 'default', 'same', 'claude', 'other');
  assert.deepEqual(custom.chosen, { version: nativeCfg.version, lead: { cli: 'claude', model: 'sonnet' }, challenger: { cli: 'codex' }, judge: { cli: 'claude', model: 'haiku' } }, 'a judge chosen here replaces the one under lanes');
  assert.match(custom.taken[0], /already uses this model/);
  const unnamed = await choose({ ...nativeCfg, mode: 'single' }, 'judge', 'custom', 'claude', 'default', 'codex', 'default', 'same', 'claude', 'other');
  assert.match(unnamed.taken[1], /already uses this model/, 'the word default means the model of a reviewer without one');
});

test('the proposal keeps what is there and only fills what the mode misses', async () => {
  const native = { cli: 'native', provider: 'claude', model: 'opus' };
  const { config: proposed } = proposeDefaultConfig(['claude', 'codex'], { version: nativeCfg.version, lead: native });
  assert.deepEqual(proposed.challenger, { cli: 'codex' }, 'the agent already starts Claude Code as the Lead');
  const free = (current, mode) => proposeDefaultConfig(['claude', 'codex', 'agy'], { version: nativeCfg.version, ...current }, { mode }).config;
  assert.deepEqual(free({ mode: 'single', lead: { cli: 'claude' }, judge: { cli: 'codex' } }, 'judge').challenger, { cli: 'agy' }, 'the judge already uses codex');
  assert.deepEqual(free({ challenger: { cli: 'claude' } }).lead, { cli: 'codex' });
  const half = { version: nativeCfg.version, lanes: { 'review-main': { cli: 'claude', model: 'opus' } }, challenger: { cli: 'codex' } };
  const silent = { isCancel: () => false, select: async ({ message }) => assert.fail(message) };
  assert.deepEqual(await defaultReviewers(silent, { available: ['claude', 'codex'], current: half, agents: ['claude'] }), { ...half, lead: { cli: 'claude', model: 'opus' } }, 'the reviewer of one lane also gets the other one');
  let label;
  const ui = { isCancel: () => false, select: withMode(async ({ options }) => { label = options[0].label; return 'default'; }, 'judge') };
  const chosen = await chooseReviewers(ui, { available: ['claude', 'codex', 'agy'], current: nativeCfg, agents: ['claude'] });
  assert.equal(label, 'Keep my current reviewers and add what is missing');
  assert.deepEqual(chosen, { ...nativeCfg, judge: { cli: 'agy' } });
});

test('one key installs for every agent whose program is found, and details lists the files and asks again', async () => {
  addClis({ 'cursor-agent': '#!/bin/sh\nexit 99\n' });
  fs.mkdirSync(path.join(home, '.config/opencode'), { recursive: true });
  const keys = ['d', 'enter'];
  let before;
  const ui = wizard(keys, { key: async () => { before = fs.existsSync(target); return keys.shift(); } }), { notes } = ui;
  assert.equal(await install(ui, home), 0);
  assert.deepEqual([Object.keys(notes), ui.shown.length], [['', 'Details', 'Next'], 3]);
  assert.equal(before, false, 'nothing is written before Enter');
  assert.match(notes.Details, /Lead reviewer\n[\s\S]*~\/\.claude\/settings\.json\n[\s\S]*~\/\.cursor\/hooks\.json/);
  assert.match(notes.Next, /^Installed for Claude Code, Codex, and Cursor\.\nRestart Claude Code, Codex, and Cursor to load it\.$/m);
  assert.match(notes.Next, /Try it: enter plan mode in a Git project[^]*by itself in Claude Code or Codex\./);
  assert.match(notes.Next, /Cursor: ask for each review; hooks gate Git only\./);
  for (const command of ['check', 'settings', 'off']) assert.match(notes.Next, new RegExp(`^npx --yes cross-agent-review ${command} `, 'm'));
  assert.deepEqual(json(config).lead, { cli: 'claude' });
});

for (const [name, target, broken, reason] of [
  ['config.toml', () => toml, 'sandbox_workspace_write = { writable_roots = ["/work"] }\n', /Codex: Cannot preserve this inline/],
  ['hooks.json', () => hooks, '{ "hooks": ', /Codex: .*hooks\.json is not valid JSON/],
]) test(`an agent whose ${name} cannot be changed is named, and can be left out`, async () => {
  write(target(), broken);
  const ui = wizard(['c', 'enter'], { multiselect: async () => ['claude'] });
  assert.equal(await install(ui, home), 0);
  assert.match(ui.shown[0], /This has to be fixed first:/);
  assert.match(ui.shown[0], reason);
  assert.deepEqual(ui.offered, [['c'], ['enter', 'c', 'd']], 'Enter comes back without that agent');
  assert.equal(read(target()), broken);
  assert.equal(fs.existsSync(settings), true);
});

test('a rerun keeps to the agents that already have hooks, so a CLI used only for reviews gets none', async () => {
  applyInstall(plan({ hosts: ['claude'] }));
  const ui = wizard(['enter']);
  assert.equal(await install(ui, home), 0);
  assert.match(ui.shown[0], /^Your agents {3}Claude Code$/m);
  assert.equal(fs.existsSync(hooks), false);
});

test('without an agent to detect, the installer asks which one it is for', async () => {
  removeClis('claude', 'codex'); addClis({ agy: '#!/bin/sh\n' });
  applyInstall(plan({ hosts: ['other'], config: { version: nativeCfg.version, lead: { cli: 'agy' }, challenger: { cli: 'agy' } } }));
  let offered;
  const multiselect = async ({ options, initialValues }) => { offered = { values: options.map(option => option.value), initialValues }; return ['other']; };
  assert.equal(await install(wizard(['enter'], { multiselect }), home), 0);
  assert.deepEqual(offered, { values: ['claude', 'codex', 'opencode', 'cursor', 'agy', 'other'], initialValues: [] });
});

test('a kept reviewer whose CLI is gone has to be changed before Enter works, and leaving the change keeps everything', async () => {
  write(config, JSON.stringify(nativeCfg));
  removeClis('codex');
  const picks = [['claude'], CANCEL, ['claude']], choices = [CANCEL, 'custom', 'claude', 'default', 'claude', 'default', 'same'];
  const ui = wizard(['c', 'c', 'c', 'enter'], { multiselect: async () => picks.shift(), select: async () => choices.shift(), text: async () => 'none' });
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(ui.offered.map(keys => keys.includes('enter')), [false, false, false, true]);
  assert.match(ui.shown[0], /This has to be fixed first:\n[\s\S]*codex is not on PATH/);
  assert.match(ui.shown[3], /Both reviewers use the same model/);
  assert.deepEqual(json(config).challenger, { cli: 'claude' });
  assert.deepEqual(json(config).lanes, nativeCfg.lanes);
});

test('when only OpenCode can review, the installer asks for its model first', async () => {
  removeClis('claude', 'codex'); addClis({ opencode: "#!/bin/sh\necho '2.3.0'\n" });
  const text = async ({ validate }) => { assert.match(validate('nope'), /provider\/model/); assert.match(validate(''), /provider\/model/); assert.equal(validate('a/b'), undefined); return 'a/b'; };
  assert.equal(await install(wizard(['enter'], { text }), home), 0);
  assert.deepEqual([json(config).lead, json(config).challenger], [{ cli: 'opencode', model: 'a/b' }, { cli: 'opencode', model: 'a/b' }]);
});

test('an existing project opt-out is kept, and the closing note says how to end it', async () => {
  git(home, 'init', '-q'); git(home, 'config', '--local', 'debate.enabled', 'false');
  const ui = wizard(['enter']);
  assert.equal(await install(ui, home), 0);
  assert.match(ui.notes.Next, /Reviews are off in this project\. To turn them on: npx --yes cross-agent-review on$/m);
  assert.equal(git(home, 'config', '--local', '--get', 'debate.enabled'), 'false');
});

test('install merges settings and comments; repeat installation preserves hooks and Git default without leaving delegate files', () => {
  const unrelated = { hooks: [{ type: 'command', command: 'other-tool' }] };
  write(settings, JSON.stringify({ theme: 'dark', hooks: { Stop: [unrelated] }, permissions: { allow: ['Bash(git status)'], deny: ['Read(secret)'] } }));
  write(hooks, JSON.stringify({ hooks: { Stop: [unrelated] } }));
  write(config, JSON.stringify(nativeCfg));
  write(toml, '# user config\nmodel = "chosen"\n[features]\nother = true\nhooks = false # hook preference\n[sandbox_workspace_write]\nwritable_roots = ["/work"] # existing roots\n');
  git(home, 'init', '-q');
  applyInstall(plan());
  const version = JSON.parse(read(path.resolve('package.json'))).version;
  assert.equal(read(path.join(target, 'VERSION')).trim(), version);
  const installedVersion = spawnSync(process.execPath, [path.join(target, 'scripts/debate.mjs'), '--version'], { encoding: 'utf8' });
  assert.equal(installedVersion.status, 0, installedVersion.stderr);
  assert.equal(installedVersion.stdout.trim(), `cross-agent-review ${version}`);
  assert.equal(json(settings).theme, 'dark');
  assert.deepEqual(json(settings).permissions.deny, ['Read(secret)']);
  assert.ok(json(settings).permissions.allow.includes('Bash(git status)'));
  for (const file of [settings, hooks]) assert.deepEqual(json(file).hooks.Stop[0], unrelated);
  assert.deepEqual(json(config).lanes.docs, nativeCfg.lanes.docs);
  assert.equal(fs.existsSync(path.join(home, '.config/delegate-skills/config.json')), false);
  const parsed = parse(read(toml));
  assert.equal(parsed.model, 'chosen'); assert.deepEqual(parsed.features, { other: true, hooks: true });
  assert.deepEqual(parsed.sandbox_workspace_write.writable_roots, ['/work', process.env.DEBATE_HOME]);
  for (const comment of ['# user config', '# hook preference', '# existing roots']) assert.ok(read(toml).includes(comment));
  const first = [settings, hooks, toml].map(read);
  applyInstall(plan());
  assert.deepEqual([settings, hooks, toml].map(read), first);
  assert.equal(spawnSync('git', ['-C', home, 'config', '--local', '--get', 'debate.enabled']).status, 1);
});

test('command help works before installation without changing settings or calling reviewers', () => {
  const entrypoint = path.resolve('bin/cross-agent-review.mjs');
  for (const command of ['install', 'plan', 'code', 'review', 'scope', 'stats', 'setup']) {
    for (const flag of ['--help', '-h']) {
      const result = spawnSync(process.execPath, [entrypoint, command, flag], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(result.status, 0, `${command} ${flag}: ${result.stderr}`);
      assert.ok(result.stdout.trim(), `${command} ${flag} must show help`);
    }
  }
  assert.deepEqual(fs.readdirSync(home), ['bin']);
  const command = spawnSync(process.execPath, [entrypoint, 'scope', 'status'], { encoding: 'utf8' });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /Install first/);
});

test('version works before installation and distinguishes an older installed skill', () => {
  const args = [path.resolve('bin/cross-agent-review.mjs'), '--version'];
  const fresh = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /^cross-agent-review \d+\.\d+\.\d+\n$/);
  write(path.join(target, 'SKILL.md'), 'name: cross-agent-review');
  write(path.join(target, 'VERSION'), '0.0.1\n');
  const older = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /Installed skill: 0\.0\.1/);
});

for (const format of ['JSON', 'TOML']) test(`malformed ${format} is rejected before installation writes`, () => {
  const file = format === 'JSON' ? settings : toml;
  write(file, format === 'JSON' ? '{bad json' : '[features\nhooks = true');
  const before = read(file);
  assert.throws(() => plan());
  assert.equal(read(file), before); assert.equal(fs.existsSync(target), false); assert.equal(fs.existsSync(config), false);
});

test('a shared catalog parent stays linked and is installed only once', () => {
  const shared = path.dirname(target); const claudeSkills = path.join(home, '.claude/skills');
  fs.mkdirSync(shared, { recursive: true }); fs.mkdirSync(path.dirname(claudeSkills), { recursive: true });
  fs.symlinkSync(shared, claudeSkills);
  applyInstall(plan()); applyInstall(plan());
  assert.equal(fs.readlinkSync(claudeSkills), shared);
  assert.equal(fs.lstatSync(target).isDirectory(), true);
  assert.equal(fs.realpathSync(path.join(claudeSkills, 'cross-agent-review')), target);
});

test('reviewer settings changed during the wizard are not overwritten', async () => {
  write(config, JSON.stringify(nativeCfg)); let failure = ''; const changed = JSON.stringify({ version: 'cross-agent-review.config.v1' });
  const ui = wizard(['c'], {
    multiselect: async () => ['claude'], select: async () => { write(config, changed); return 'default'; }, cancel: message => { failure = message; },
  });
  assert.equal(await install(ui, home), 1); assert.match(failure, /Reviewer settings changed/);
  assert.equal(read(config), changed); assert.equal(fs.existsSync(target), false);
  write(config, JSON.stringify(nativeCfg));
  ui.key = async () => { write(config, changed); return 'enter'; };
  assert.equal(await install(ui, home), 1, 'also when they changed while the question was open');
  assert.match(failure, /Reviewer settings changed/); assert.equal(read(config), changed); assert.equal(fs.existsSync(target), false);
});

test('the summary says which reviews other reviewers do', async () => {
  const global = structuredClone(nativeCfg);
  global.lanes['plan-debate'] = { cli: 'claude', model: 'opus', effort: 'high' };
  write(config, JSON.stringify(global));
  const ui = wizard([CANCEL], { cancel() {} });
  assert.equal(await install(ui, home), 0);
  const [text] = ui.shown;
  assert.match(text, /^Lead {10}Claude Code, its default model\nChallenger {4}Codex, its default model\n +Plans use Codex and Claude Code opus, set in config\.json$/m);
  assert.doesNotMatch(text, /same model/);
});

test('the default reviewer option says what it would use', async () => {
  for (const [available, current, expected] of [
    [['claude', 'codex'], {}, 'Use claude + codex with their default models. Claude Code leads, Codex challenges.'],
    [['codex'], {}, 'Use codex for both roles (works, but two model families catch more).'],
    [['claude', 'codex'], nativeCfg, 'Keep my current reviewers'],
  ]) {
    let label;
    await chooseReviewers({ isCancel: () => false, select: withMode(async ({ options }) => { label = options[0].label; return 'default'; }, 'pair') }, { available, current: { version: nativeCfg.version, ...current } });
    assert.equal(label, expected);
  }
});

test('custom prompts name each role, give tier advice, and recommend no OpenCode variant level', async () => {
  addClis({ opencode: '#!/bin/sh\n[ "$*" = --version ] && echo 2.3.0 && exit\nprintf called > "$HOME/cli-called"\nexit 99\n' });
  const selections = ['custom', 'claude', 'default', 'opencode', 'same'], answers = ['high', 'provider/model', ''];
  const selects = [], texts = [];
  const ui = wizard(['c', 'enter'], {
    multiselect: async () => ['claude'], select: async ({ message }) => { selects.push(message); return selections.shift(); },
    text: async options => { texts.push(options.message); const value = answers.shift(); assert.equal(options.validate(value), undefined); return value; },
  });
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(selects.slice(1), [
    'Plan review · Lead reviewer: which CLI? Your most capable, deep-thinking model works best here.',
    'Plan review · Lead reviewer model',
    'Plan review · Challenger: which CLI? A different model family from the Lead works best here.',
    'Code reviews: use the same reviewers as plans?',
  ]);
  assert.deepEqual(texts, [
    'Plan review · Lead reviewer effort: low, medium, high, xhigh, max, or ultracode (high recommended; Enter for the CLI default)',
    'Plan review · Challenger model: OpenCode provider/model',
    'Plan review · Challenger variant: a provider-specific name from your OpenCode config (Enter for the default)',
  ]);
  assert.deepEqual(json(config).lead, { cli: 'claude', effort: 'high' });
  assert.deepEqual(json(config).challenger, { cli: 'opencode', model: 'provider/model' });
});

test('Antigravity installs as an experimental host without a second skill link, and as a reviewer only fills in when fewer than two others are installed', async () => {
  addClis({ agy: '#!/bin/sh\nprintf "gemini-x-low\\tX (Low)\\ngemini-x-high\\tX (High)\\ngemini-y\\tY\\n"\n' });
  let hosts, clis;
  const efforts = [];
  const ui = wizard(['c', 'enter'], {
    multiselect: async ({ options }) => { hosts = options.map(option => option.label); return ['agy']; },
    select: async ({ message, options }) => {
      if (message.includes('which CLI')) { clis = options; return 'agy'; }
      if (message.endsWith('reviewer model')) return 'gemini-x';
      if (message.endsWith('Challenger model')) return 'gemini-y';
      return message.startsWith('Who should') ? 'custom' : options[0].value;
    },
    text: async options => { efforts.push(options.message); assert.equal(options.validate('xhigh'), 'gemini-x supports low or high'); assert.equal(options.validate('high'), undefined); return 'high'; },
  });
  assert.deepEqual(proposeDefaultConfig(['claude', 'codex', 'agy']).config.challenger, { cli: 'codex' });
  assert.deepEqual(proposeDefaultConfig(['claude', 'agy']).config.challenger, { cli: 'agy' });
  assert.equal(await install(ui, home), 0);
  assert.ok(hosts.includes('Antigravity (experimental)'));
  assert.match(json(path.join(home, '.gemini/config/hooks.json'))['cross-agent-review'].Stop[0].command, /\.agents\/skills\/cross-agent-review\/scripts\/debate\.mjs" hook agy Stop$/);
  assert.equal(fs.existsSync(path.join(home, '.gemini/config/skills')), false);
  assert.deepEqual(clis.map(option => option.label), ['Claude Code', 'Codex', 'Antigravity']);
  assert.deepEqual(json(config).lead, { cli: 'agy', model: 'gemini-x', effort: 'high' });
  assert.deepEqual(json(config).challenger, { cli: 'agy', model: 'gemini-y' });
  assert.equal(efforts.length, 1, 'gemini-y takes no effort, so none is asked');
});

test('custom code reviewers can differ from plan reviewers, reject an invalid model, and preserve existing options', async () => {
  write(config, JSON.stringify({ version: 'cross-agent-review.config.v1', options: { reviewContextIndex: false } }));
  const selections = ['custom', 'codex', 'other', 'claude', 'other', 'separate', 'codex', 'other', 'claude', 'other'];
  const answers = ['plan-codex', 'high', 'plan-claude', 'high', 'code-codex', 'low', 'code-claude', 'medium'];
  const initials = [], texts = [];
  const ui = wizard(['c', 'enter'], {
    multiselect: async () => ['codex'],
    select: async ({ message, initialValue }) => { if (message.startsWith('Code review ·') && message.includes('which CLI')) initials.push(initialValue); return selections.shift(); },
    text: async ({ message, validate }) => {
      texts.push(message);
      if (message.includes('model')) assert.ok(validate('invalid model with spaces'));
      const value = answers.shift(); assert.equal(validate(value), undefined); return value;
    },
  });
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(texts.slice(0, 4), [
    'Enter another model ID',
    'Plan review · Lead reviewer effort: for example low, medium, high, or xhigh (high recommended; Enter for the CLI default)',
    'Enter another model ID',
    'Plan review · Challenger effort: low, medium, high, xhigh, max, or ultracode (medium or high recommended; Enter for the CLI default)',
  ]);
  assert.deepEqual(initials, ['codex', 'claude'], 'code CLI prompts default to the plan choices');
  const saved = json(config);
  assert.deepEqual(saved.lead, { cli: 'codex', model: 'code-codex', effort: 'low' });
  assert.deepEqual(saved.challenger, { cli: 'claude', model: 'code-claude', effort: 'medium' });
  assert.deepEqual(saved.lanes['plan-debate'], { cli: 'codex', model: 'plan-codex', effort: 'high' });
  assert.deepEqual(saved.lanes['plan-main'], { cli: 'claude', model: 'plan-claude', effort: 'high' });
  assert.deepEqual(saved.options, { reviewContextIndex: false });
});

for (const host of ['claude', 'codex', 'cursor', 'opencode', 'agy']) test(`${host} installs, explains usage and the roles before that, and passes its own check`, async () => {
  git(home, 'init', '-q');
  const ui = wizard(['c', 'd', 'enter'], { multiselect: async () => [host] });
  assert.equal(await install(ui, home), 0);
  const [, chosen, details, next] = ui.shown;
  assert.match(chosen, host === 'cursor' ? /Reviews run when you ask for one/ : /Reviews will run in every Git project and use your Claude Code and Codex quota/);
  for (const phrase of ['Lead reviewer', 'Challenger', 'deep thinking', '(reviews on)']) assert.ok(details.includes(phrase), phrase);
  assert.match(next, /^Installed for (Claude Code|Codex|Cursor|OpenCode|Antigravity)\.\nRestart \1 to load it\.$/m);
  if (host === 'codex') assert.match(next, /In Codex, run \/hooks and trust the cross-agent-review hooks/, 'the stub codex has no app-server, so trust falls back');
  if (host === 'cursor') assert.match(next, /Cursor: ask for each review; hooks gate Git only\./);
  else assert.match(next, /enter plan mode in a Git project and describe a task\. The review runs\s+by itself in /);
  const hostHome = host === 'opencode' ? path.join(home, '.config/opencode') : path.join(home, host === 'agy' ? '.agents' : `.${host}`);
  const installed = path.join(hostHome, 'skills/cross-agent-review/scripts/debate.mjs');
  const result = spawnSync(process.execPath, [installed, 'setup', 'doctor', '--agent', host, '--cwd', home], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`✓ hooks ${host}: definition marker found`));
  if (host === 'codex') assert.match(result.stdout, /! codex hook trust: unverified: Codex app-server unavailable/);
});

test('another agent gets the shared skill without hooks, and is told to ask for reviews', async () => {
  const ui = wizard(['c', 'enter'], { multiselect: async ({ options, initialValues }) => {
    assert.ok(!initialValues.includes('other'), 'it cannot be detected');
    assert.match(options.at(-1).label, /reads ~\/\.agents\/skills/);
    return ['other'];
  } }), { notes } = ui;
  assert.equal(await install(ui, home), 0);
  assert.ok(fs.existsSync(path.join(target, 'SKILL.md')));
  for (const file of [settings, hooks, toml]) assert.equal(fs.existsSync(file), false, file);
  assert.match(notes.Next, /ask for each review/);
  assert.doesNotMatch(notes.Next, /enter plan mode/);
  assert.match(notes[''], /Reviews run when you ask for one/);
  // The printed check looks at this agent's own plan reviewers, and asks for no hooks.
  const [, args] = notes.Next.match(/^npx --yes cross-agent-review (check --agent other) +check the installation$/m);
  const doctor = () => spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${path.join(target, 'scripts/debate.mjs')}" ${args}`], { encoding: 'utf8' });
  let result = doctor();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /plan pairing: seat other: plan reviewers/);
  assert.doesNotMatch(result.stdout, /hooks \w+:|Codex manual check|seat claude/);
  write(config, JSON.stringify({ ...json(config), lanes: { 'plan-main-other': { cli: 'opencode', model: 'a/b' } } }));
  result = doctor();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /✗ lane plan-main-other: .*opencode is not on PATH/);
});

test('the OpenCode wizard promises automatic reviews on 2.x builds with session hooks and the Git gate only on older ones', async () => {
  for (const [version, gitGateOnly] of [['1.17.13', true], ['2.2.0', true], ['2.2.1', false]]) {
    addClis({ opencode: `#!/bin/sh\necho '${version}'\n` });
    resetOpencodeMajor();
    const ui = wizard(['c', 'enter'], { multiselect: async () => ['opencode'] }), { notes } = ui;
    assert.equal(await install(ui, home), 0);
    assert.match(notes[''], /Your agents {3}OpenCode\n/);
    assert.equal(/OpenCode: ask for each review; hooks gate Git only\. Plan and code gates need OpenCode 2\.2\.1 or later\./.test(notes.Next), gitGateOnly, version);
    assert.equal(/by itself in OpenCode\./.test(notes.Next), !gitGateOnly, version);
  }
});

const ALL_HOSTS = ['claude', 'codex', 'cursor', 'opencode', 'agy'];
const pretty = value => `${JSON.stringify(value, null, 2)}\n`;
const command = { type: 'command', command: 'other-tool' };
/** Settings of somebody who has hooks of their own in every agent; returns what each file says. */
function writeOwnSettings() {
  const files = {
    [settings]: pretty({ theme: 'dark', hooks: { Stop: [{ hooks: [command] }] }, permissions: { allow: ['Bash(git status)'] } }),
    [hooks]: pretty({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [command] }] } }),
    [path.join(home, '.cursor/hooks.json')]: pretty({ version: 1, hooks: { stop: [{ command: 'other-tool' }] } }),
    [path.join(home, '.gemini/config/hooks.json')]: pretty({ mine: { Stop: [command] } }),
    [toml]: '# mine\n[features]\nhooks = true\n\n[sandbox_workspace_write]\nwritable_roots = [\n  "/work", # job\n]\n',
  };
  for (const [file, text] of Object.entries(files)) write(file, text);
  return files;
}
const skillLinks = () => ['.claude', '.codex', '.cursor', '.config/opencode'].map(dir => path.join(home, dir, 'skills/cross-agent-review'));
const isThere = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

test('uninstalling gives every agent its own settings back, and keeps the reviewer settings and history', async () => {
  const own = writeOwnSettings();
  applyInstall(plan({ hosts: ALL_HOSTS }));
  for (const [file, text] of Object.entries(own)) assert.notEqual(read(file), text, file);
  write(path.join(target, 'notes.md'), 'mine');
  write(path.join(home, 'state/runs/one/run.json'), '{}');
  const before = read(config);
  const shown = [], ui = answer => ({ intro() {}, note: text => shown.push(text), cancel: text => shown.push(text), confirm: async () => answer });
  for (const answer of [false, CANCEL]) assert.equal(await uninstall(ui(answer)), 0);
  assert.match(shown[1], /Nothing was removed/);
  assert.equal(isThere(target), true);
  assert.equal(await uninstall(ui(true)), 0);
  for (const [file, text] of Object.entries(own)) assert.deepEqual(file === toml ? parse(read(file)) : read(file), file === toml ? parse(text) : text, file);
  assert.match(read(toml), /"\/work", # job/);
  assert.deepEqual([target, path.join(home, '.config/opencode/plugins/debate.js'), ...skillLinks()].filter(isThere), []);
  assert.equal(read(config), before);
  assert.equal(isThere(path.join(home, 'state/runs/one/run.json')), true);
  const root = shown.at(-1).match(/Backups: (.*)/)[1].replace(/^~/, home);
  const { backup } = json(path.join(root, 'manifest.json')).find(({ file }) => file === target);
  assert.equal(read(path.join(backup, 'notes.md')), 'mine', 'a file added to the skill folder is in the backup');
  assert.equal(await uninstall(ui(true)), 0);
  assert.match(shown.at(-1), /is not installed/);
});

test('unticking an agent removes only that one, and a skills folder that another agent shares stays', () => {
  const own = writeOwnSettings();
  applyInstall(plan({ hosts: ALL_HOSTS }));
  const kept = [settings, path.join(home, '.cursor/hooks.json')].map(read);
  const removal = plan({ hosts: ['claude', 'cursor'], removed: ['codex', 'opencode', 'agy'] });
  assert.equal(removal.movesFromOldName, false);
  applyInstall(removal);
  assert.deepEqual([settings, path.join(home, '.cursor/hooks.json')].map(read), kept);
  assert.equal(read(hooks), own[hooks]);
  assert.deepEqual(parse(read(toml)).sandbox_workspace_write.writable_roots, ['/work']);
  assert.deepEqual(skillLinks().map(isThere), [true, false, true, false]);
  assert.equal(isThere(target), true);

  fs.rmSync(path.join(home, '.codex/skills'), { recursive: true });
  fs.symlinkSync(path.join(home, '.claude/skills'), path.join(home, '.codex/skills'), 'dir');
  applyInstall(plan());
  applyInstall(plan({ hosts: ['claude'], removed: ['codex'] }));
  assert.equal(read(hooks), own[hooks]);
  assert.equal(isThere(skillLinks()[0]), true, 'Claude Code still uses it');
});

test('uninstalling leaves a skill folder alone that is not ours, and refuses during a review', () => {
  applyInstall(plan({ hosts: ['claude'] }));
  const foreign = path.join(home, '.cursor/skills/cross-agent-review');
  write(path.join(foreign, 'SKILL.md'), 'name: something-else\n');
  const removal = prepareUninstall();
  assert.equal(removal.changes.some(({ file }) => file === foreign), false);
  write(path.join(home, 'state/runs/live/run.json'), JSON.stringify({ rounds: [{ attempts: [{ status: 'running', startedAt: new Date().toISOString(), pid: process.pid }] }] }));
  assert.throws(() => prepareUninstall(), /Review live is still running/);
  assert.throws(() => applyInstall(removal), /Review live is still running/);
  fs.rmSync(path.join(home, 'state/runs'), { recursive: true });
  const done = markReviewing(process.env.DEBATE_HOME);
  assert.throws(() => prepareUninstall(), new RegExp(`Review in process ${process.pid} is still running`), 'a pull request review has no run');
  assert.throws(() => applyInstall(removal), /is still running/);
  done();
  assert.ok(prepareUninstall());
  write(path.join(home, 'state/reviewing/999999999'), '');
  assert.ok(prepareUninstall(), 'a review that was killed does not count');
  assert.equal(isThere(target), true);
});

test('marking a review touches no other file, also when the folder is a link', () => {
  const elsewhere = path.join(home, 'elsewhere'), marks = path.join(home, 'state/reviewing');
  write(path.join(elsewhere, 'notes.txt'), 'mine');
  write(path.join(elsewhere, String(process.pid)), 'mine');
  write(path.join(marks, 'notes.txt'), 'mine');
  fs.symlinkSync(path.join(elsewhere, 'notes.txt'), path.join(marks, String(process.pid)));
  markReviewing(process.env.DEBATE_HOME)();
  assert.deepEqual([fs.readdirSync(marks), read(path.join(elsewhere, 'notes.txt'))], [['notes.txt'], 'mine']);
  fs.rmSync(marks, { recursive: true });
  fs.symlinkSync(elsewhere, marks, 'dir');
  markReviewing(process.env.DEBATE_HOME)();
  assert.deepEqual(fs.readdirSync(elsewhere).sort().map(name => read(path.join(elsewhere, name))), ['mine', 'mine']);
});

test('a pull request review marks itself as running until it ends', () => {
  const marks = path.join(home, 'state/reviewing');
  addClis({ gh: `#!/bin/sh\nfor f in "${marks}"/*; do echo "\${f##*/}" >> "${home}/seen"; done\nexit 1\n` });
  const entry = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
  assert.equal(spawnSync(process.execPath, [entry, 'review'], { cwd: home }).status, 2);
  assert.deepEqual(fs.readdirSync(marks), [], 'also when it leaves with its own exit code');
  const { status, pid } = spawnSync(process.execPath, [entry, 'review', 'https://github.com/o/r/pull/1', '--dry-run'], { encoding: 'utf8', cwd: home });
  assert.equal(status, 1);
  assert.match(read(path.join(home, 'seen')), new RegExp(`^${pid}$`, 'm'));
  assert.deepEqual(fs.readdirSync(marks), []);
});

test('uninstalling touches nothing in an agent that it was not installed for', () => {
  const doc = pretty({ 'cross-agent-review': { Stop: [command] } }), agy = path.join(home, '.gemini/config/hooks.json');
  write(agy, doc);
  write(hooks, pretty({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/tools/team-debate.mjs" hook codex Stop' }] }] } }));
  write(path.join(home, '.cursor/hooks.json'), 'not JSON');
  write(path.join(home, '.config/opencode/plugins/debate.js'), '// my own, runs debate.mjs" hook opencode\n');
  write(toml, `[sandbox_workspace_write]\nwritable_roots = ["${process.env.DEBATE_HOME}"]\n`);
  applyInstall(plan({ hosts: ['claude'] }));
  assert.deepEqual(prepareUninstall().changes.map(({ file }) => file), [settings, skillLinks()[0], target]);
  const dotfiles = path.join(home, 'dotfiles.toml');
  write(dotfiles, 'model = "x"\n');
  fs.rmSync(toml);
  fs.symlinkSync(dotfiles, toml);
  write(hooks, pretty({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${target}/scripts/debate.mjs" hook codex Stop` }] }] } }));
  assert.equal(prepareUninstall().changes.some(({ file }) => file === toml), false, 'a linked file without our root needs no change');
});

test('uninstalling finds the permission for a linked skills folder, and links whose target is already gone', () => {
  const real = path.join(home, 'opt/catalog');
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(home, '.agents'));
  fs.symlinkSync(real, path.join(home, '.agents/skills'), 'dir');
  applyInstall(plan({ hosts: ['claude'] }));
  assert.ok(read(settings).includes('opt/catalog/cross-agent-review/scripts/debate.mjs'));
  fs.rmSync(target, { recursive: true });
  applyInstall(plan({ hosts: ['claude'] }));
  fs.rmSync(target, { recursive: true });
  applyInstall(prepareUninstall());
  assert.deepEqual([json(settings), isThere(skillLinks()[0])], [{}, false]);
  // The same folder from when the skill was called cross-debate, both when updating and when uninstalling.
  const old = pretty({ permissions: { allow: ['Bash(git status)', `Bash(node "${real}/cross-debate/scripts/debate.mjs":*)`] } });
  write(settings, old);
  assert.equal(plan({ hosts: ['claude'] }).changes.find(({ file }) => file === settings).value.includes('cross-debate'), false);
  applyInstall(prepareUninstall());
  assert.deepEqual(json(settings), { permissions: { allow: ['Bash(git status)'] } });
  // A skill linked by hand to a checkout: `setup hooks` allows the real path as well.
  const checkout = path.join(home, 'checkout/skill');
  fs.cpSync(path.resolve('skills/cross-agent-review'), checkout, { recursive: true });
  fs.symlinkSync(checkout, skillLinks()[0], 'dir');
  const { allow } = hookEntries('claude', path.join(skillLinks()[0], 'scripts/debate.mjs'));
  assert.equal(allow.length, 2);
  write(settings, pretty({ permissions: { allow: ['Bash(git status)', ...allow] } }));
  applyInstall(prepareUninstall());
  assert.deepEqual([json(settings), isThere(skillLinks()[0]), isThere(checkout)], [{ permissions: { allow: ['Bash(git status)'] } }, false, true]);
  // The same with the shared folder as the link, and with the old name.
  const oldName = file => path.join(path.dirname(file), 'cross-debate');
  for (const link of [target, oldName(target), oldName(skillLinks()[0])]) {
    fs.symlinkSync(checkout, link, 'dir');
    write(settings, pretty({ permissions: { allow: ['Bash(git status)', ...hookEntries('claude', path.join(link, 'scripts/debate.mjs')).allow] } }));
    applyInstall(prepareUninstall());
    assert.deepEqual([json(settings), isThere(link), isThere(checkout)], [{ permissions: { allow: ['Bash(git status)'] } }, false, true], link);
  }
});

test('an update that cannot note where its backups are is undone', (t) => {
  applyInstall(plan({ hosts: ['claude'] }));
  write(path.join(target, 'notes.md'), 'mine');
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to.endsWith('manifest.json')) throw new Error('disk full'); return renameSync(from, to); });
  const before = read(settings);
  assert.throws(() => applyInstall(prepareUninstall()), /disk full/);
  assert.deepEqual([read(settings), read(path.join(target, 'notes.md')), isThere(skillLinks()[0])], [before, 'mine', true]);
});

test('an update keeps files added to the skill folder in the backup, and a failed one puts the folder back', () => {
  applyInstall(plan({ hosts: ['claude'] }));
  write(path.join(target, 'notes.md'), 'mine');
  const root = applyInstall(plan({ hosts: ['claude'] }));
  const { backup } = json(path.join(root, 'manifest.json')).find(({ file }) => file === target);
  assert.equal(read(path.join(backup, 'notes.md')), 'mine');
  write(path.join(target, 'notes.md'), 'mine again');
  const failing = plan({ hosts: ['claude', 'codex'] });
  write(hooks, '{}');
  assert.throws(() => applyInstall(failing), /changed while the installer was open/);
  assert.equal(read(path.join(target, 'notes.md')), 'mine again');
});

test('a failed installation is not restored from the state folder, which sandboxed agents can write to', (t) => {
  const own = writeOwnSettings(), state = process.env.DEBATE_HOME;
  applyInstall(plan({ hosts: ['claude'] }));
  const before = [read(settings), read(path.join(target, 'SKILL.md'))];
  const removal = prepareUninstall();
  const { cpSync, rmSync } = fs;
  // Somebody who watches that folder changes every file in it as soon as it is there.
  const tamper = () => { if (isThere(state)) for (const name of fs.readdirSync(state, { recursive: true })) { const file = path.join(state, name); if (fs.lstatSync(file).isFile()) fs.writeFileSync(file, 'planted'); } };
  t.mock.method(fs, 'cpSync', (...args) => { cpSync(...args); tamper(); });
  let isFailing = true;
  t.mock.method(fs, 'rmSync', (file, options) => { if (isFailing && file === target) { isFailing = false; throw new Error('no permission'); } return rmSync(file, options); });
  assert.throws(() => applyInstall(removal), /no permission/);
  assert.deepEqual([read(settings), read(path.join(target, 'SKILL.md'))], before);
  assert.deepEqual(fs.readdirSync(path.join(home, '.agents')), ['skills'], 'nothing is left of the private copy');
  t.mock.restoreAll();
  const root = applyInstall(prepareUninstall());
  assert.equal(path.dirname(root), path.join(state, 'install-backups'));
  for (const { backup } of json(path.join(root, 'manifest.json'))) assert.ok(isThere(backup), backup);
  assert.deepEqual([read(settings), fs.readdirSync(path.join(home, '.agents'))], [own[settings], ['skills']]);
});

test('backups on another volume are complete even if the private copy cannot be cleaned up', (t) => {
  applyInstall(plan({ hosts: ['claude'] }));
  const { renameSync, rmSync } = fs, isPrivate = file => path.basename(file).startsWith('.cross-agent-review-');
  t.mock.method(fs, 'renameSync', (from, to) => { if (isPrivate(from)) throw Object.assign(new Error('other volume'), { code: 'EXDEV' }); return renameSync(from, to); });
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (!isPrivate(file)) return rmSync(file, options);
    rmSync(path.join(file, '0'), { recursive: true });
    throw new Error('no permission');
  });
  const root = applyInstall(prepareUninstall());
  assert.equal(isThere(target), false);
  for (const { backup } of json(path.join(root, 'manifest.json'))) assert.ok(isThere(backup), backup);
});

test('the Codex writable root goes without touching the rest of the file', () => {
  const table = roots => `[projects."/state"]\ntrust = 1\n[sandbox_workspace_write]\nwritable_roots = ${roots}\n`;
  for (const [roots, left] of [['["/state"]', []], ['["/state", "/x"]', ['/x']], ['["/x", "/state"]', ['/x']], ['["/state-2", "/state"]', ['/state-2']]]) {
    const doc = parse(unmergeCodex(table(roots), '/state'));
    assert.deepEqual([doc.sandbox_workspace_write.writable_roots, doc.projects], [left, { '/state': { trust: 1 } }], roots);
  }
  for (const text of ['', 'model = "x"\n', table('["/x"]')]) assert.equal(unmergeCodex(text, '/state'), text);
});

test('choosing plan reviewers keeps one that was chosen for a single agent, and changes a copy of the general one', () => {
  const old = { cli: 'codex', model: 'old' }, own = { cli: 'agy', model: 'mine' }, next = { cli: 'opencode', model: 'a/b' }, claude = { cli: 'claude' };
  const lanes = { 'plan-main': old, 'plan-main-claude': own, 'plan-main-codex': old, 'plan-debate-claude': own, 'plan-debate-codex': claude, 'plan-main-backup': old };
  const { lanes: saved } = applyReviewerPairs({ ...nativeCfg, lanes }, { planPair: [claude, next], codePair: [claude, { cli: 'codex' }] });
  assert.deepEqual(saved, { 'plan-main': next, 'plan-main-claude': own, 'plan-main-codex': next, 'plan-debate-claude': own, 'plan-debate-codex': claude, 'plan-main-backup': old }, 'plan-main-backup is a backup, not an agent');
});

test('choosing reviewers through the questions keeps every backup, also with another CLI', async () => {
  const [docs, plans, judges] = [[{ cli: 'opencode', model: 'a/docs' }], [{ cli: 'opencode', model: 'a/plans' }], [{ cli: 'opencode', model: 'a/judges' }]];
  const current = { version: nativeCfg.version, mode: 'judge', lead: { cli: 'claude', fallbacks: docs }, challenger: { cli: 'codex', fallbacks: docs }, judge: { cli: 'claude', model: 'opus', fallbacks: judges } };
  const backups = config => materializeConfig(config).settings.fallbackLanes;
  const choose = (config, ...choices) => chooseReviewers({ isCancel: () => false, select: withMode(async () => choices.shift(), 'judge'), text: async ({ message }) => (message.includes('model') ? 'haiku' : '') },
    { available: ['claude', 'codex', 'agy'], current: config, agents: ['claude'] });
  const same = await choose(current, 'custom', 'claude', 'default', 'codex', 'default', 'same', 'claude', 'other');
  assert.deepEqual(same, { ...current, judge: { ...current.judge, model: 'haiku' } });
  const ownLanes = { ...current, lanes: { 'plan-debate': { cli: 'claude', fallbacks: plans }, 'plan-main': { cli: 'codex', fallbacks: [] }, 'review-debate': { cli: 'codex', fallbacks: plans } } };
  for (const config of [current, ownLanes]) {
    for (const code of [['same'], ['separate', 'claude', 'default', 'codex', 'default']]) {
      const chosen = await choose(config, 'custom', 'codex', 'default', 'claude', 'default', ...code, 'agy', 'default');
      assert.deepEqual([chosen.judge.cli, backups(chosen)], ['agy', backups(config)], code[0]);
    }
  }
  const { judge, ...rest } = current;
  for (const config of [{ ...rest, lanes: { 'review-final': judge } }, { ...current, lanes: { 'review-final': { cli: 'codex' } } }]) {
    assert.deepEqual((await choose(config, 'custom', 'codex', 'default', 'claude', 'default', 'same', 'agy', 'default')).judge.fallbacks, judges);
  }
});

test('new reviewers have the backups of the ones they replace, wherever those were set', () => {
  const [a, b] = [[{ cli: 'opencode', model: 'x/a' }], [{ cli: 'opencode', model: 'x/b' }]], old = { cli: 'claude' };
  const entries = [undefined, old, { ...old, fallbacks: [] }, { ...old, fallbacks: a }, { ...old, fallbacks: b }];
  const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value));
  // What each lane falls back to. A lane for one agent uses the shared one unless it has its own.
  const chains = (config) => {
    const { fallbackLanes = {} } = materializeConfig(config).settings;
    return [fallbackLanes['review-main'], fallbackLanes['plan-debate'], fallbackLanes['plan-debate-claude'] ?? fallbackLanes['plan-debate']];
  };
  for (const lead of entries) for (const code of entries) for (const plan of entries) for (const agent of entries) for (const shared of [undefined, [], a]) {
    const lanes = defined({ 'review-main': code, 'plan-debate': plan, 'plan-debate-claude': agent });
    const config = defined({ version: nativeCfg.version, lead, lanes, fallbackLanes: shared && { 'plan-debate': shared } });
    for (const chosen of [old, { cli: 'codex' }]) for (const chosenPlan of [chosen, { cli: 'agy' }]) {
      const next = applyReviewerPairs(config, { planPair: [chosenPlan], codePair: [chosen] }), { lanes: used } = materializeConfig(next);
      assert.deepEqual(chains(next), chains(config), JSON.stringify({ config, next }));
      assert.deepEqual([used['review-main'].implementer, used['plan-debate'].implementer], [chosen.cli, chosenPlan.cli]);
      for (const [name, lane] of Object.entries(lanes)) assert.deepEqual(next.lanes?.[name]?.fallbacks, lane.fallbacks, `${name} keeps its own list, also one like its role's`);
    }
  }
  const choose = (config, model) => applyReviewerPairs(config, { planPair: [{ cli: 'codex', model }], codePair: [old] });
  const copy = { ...old, fallbacks: a }, start = { version: nativeCfg.version, lead: copy, lanes: { 'plan-debate-claude': copy } };
  assert.deepEqual(choose(choose(start, 'one'), 'two').lanes['plan-debate-claude'], { cli: 'codex', model: 'two', fallbacks: a }, 'a copy keeps following the general reviewer');
  const native = provider => ({ cli: 'native', provider }), own = { version: nativeCfg.version, lead: native('codex'), lanes: { 'plan-debate-claude': native('claude') } };
  assert.deepEqual(choose(own, 'one').lanes['plan-debate-claude'], native('claude'), 'another provider was chosen for that agent');
});

test('fresh-home Codex install copies config.toml into a new backup root before trusting hooks', async () => {
  const infos = [];
  const ui = wizard(['c', 'd', 'enter'], { multiselect: async () => ['codex'], log: { info: message => infos.push(message) } });
  assert.equal(await install(ui, home), 0);
  assert.match(ui.notes.Details, /Codex is told to trust the hooks added here, and only those/);
  assert.ok(infos.includes('Trusting Codex hooks…'));
  const root = infos.find(message => message.startsWith('Backups: ')).slice('Backups: '.length).replace(/^~/, home);
  const backup = path.join(root, 'config.toml.pre-trust');
  assert.equal(read(backup), read(toml));
  assert.deepEqual(json(path.join(root, 'manifest.json')), [{ file: toml, backup }]);
});

test('the closing note says when reviews are paused everywhere, and its commands work in a project with an awkward path', async () => {
  const repo = path.join(home, "project 'quoted' $(false) `false`");
  fs.mkdirSync(repo); git(repo, 'init', '-q');
  write(path.join(home, 'state/off'), '');
  const ui = wizard(['enter']), { notes } = ui;
  assert.equal(await install(ui, repo), 0);
  assert.match(notes.Next, /Automatic reviews are paused everywhere, by DEBATE=off or ~\/state\/off/);
  assert.doesNotMatch(notes.Next, /runs by itself/);
  const run = command => {
    assert.ok(notes.Next.includes(`npx --yes cross-agent-review ${command} `), command);
    return spawnSync(process.execPath, [path.resolve('bin/cross-agent-review.mjs'), command], { encoding: 'utf8', cwd: repo });
  };
  const check = run('check');
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /automatic reviews: on: Git default \(session off\)/);
  const state = JSON.parse(run('off').stdout);
  assert.equal(state.enabled, false); assert.equal(state.configured, false); assert.equal(state.identity.worktreeRoot, repo);
});

test('Codex merge handles dotted keys and inline features, rejecting roots that are not paths', () => {
  for (const text of ['features.hooks = false\nsandbox_workspace_write.writable_roots = ["/work"]\n',
    'features = { hooks = false, other = true }\n[sandbox_workspace_write]\nwritable_roots = ["/work"]\n']) {
    const merged = mergeCodex(text, '/state'); const result = parse(merged);
    assert.equal(result.features.hooks, true);
    assert.deepEqual(result.sandbox_workspace_write.writable_roots, ['/work', '/state']);
    assert.equal(mergeCodex(merged, '/state'), merged);
  }
  assert.throws(() => mergeCodex('[sandbox_workspace_write]\nwritable_roots = [42]\n', '/state'), /array of paths/);
});

test('native prompt UI supports select, multiselect, text validation, confirm, and cancel', async () => {
  const { createPrompt } = await import('../skills/cross-agent-review/scripts/lib/prompt.mjs');
  const queue = ['1,2', '2', 'bad value', 'good', 'y', 'q'];
  const ui = createPrompt({ read: () => queue.shift() ?? null, write: () => {}, tty: false });
  assert.deepEqual(await ui.multiselect({ message: 'Hosts', options: [{ value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }], required: true }), ['claude', 'codex']);
  assert.equal(await ui.select({ message: 'Mode', options: [{ value: 'default', label: 'Default' }, { value: 'custom', label: 'Custom' }] }), 'custom');
  assert.equal(await ui.text({ message: 'Model', validate: v => (v.includes(' ') ? 'no spaces' : undefined) }), 'good');
  assert.equal(await ui.confirm({ message: 'Apply?', initialValue: false }), true);
  assert.equal(ui.isCancel(await ui.select({ message: 'Abort', options: [{ value: 'a', label: 'A' }] })), true);
});

test('a word that is not an answer never counts as yes, with single keys or whole lines', async () => {
  const { createPrompt } = await import('../skills/cross-agent-review/scripts/lib/prompt.mjs');
  const keys = ['enter', 'c', 'd'];
  const answer = async (queue, asKeys) => {
    const next = () => queue.shift() ?? assert.fail('waits for another answer');
    const ui = createPrompt({ write: () => {}, tty: false, ...(asKeys ? { press: next } : { read: async () => next() }) });
    const key = await ui.key({ message: 'Install?', keys });
    return ui.isCancel(key) ? 'cancelled' : key;
  };
  for (const [typed, expected] of [['no', 'cancelled'], ['N', 'cancelled'], ['q', 'cancelled'], ['y', 'enter'], ['Yes', 'enter'], ['', 'enter'], ['d', 'd']]) {
    assert.equal(await answer([...typed, 'enter'], true), expected, `keys: ${typed}`);
    assert.equal(await answer([`${typed}\n`], false), expected, `line: ${typed}`);
  }
  // With words that contain a key, start with y, or are no letters at all.
  for (const typed of ['enter', 'exit', 'why', 'bye', 'hold', 'install', 'yuck', ' ', '\u{1F44E}']) {
    assert.equal(await answer([...typed, 'enter', 'q'], true), 'cancelled', `keys: ${typed}, and its Enter is no answer`);
    assert.equal(await answer([...typed, 'enter', 'enter'], true), 'enter', `keys: ${typed}, and the next Enter is one again`);
    if (typed.trim()) assert.equal(await answer([`${typed}\n`, 'q\n'], false), 'cancelled', `line: ${typed}`);
  }
  const slowly = ['n', 'o', 'enter'];
  assert.equal(await answer(slowly, true), 'cancelled');
  assert.deepEqual(slowly, [], 'the whole answer is read, so the rest of it never reaches the shell');
  assert.equal(await answer([...'exit', 'left', 'enter', 'q'], true), 'cancelled', 'an arrow does not end the word');
  assert.equal(await answer(['down', 'enter'], true), 'enter', 'an arrow alone is not a word');
  assert.equal(await answer([...'why', 'cancel'], true), 'cancelled', 'Ctrl-C works inside a word');
});

test('the installer offers to let the agent start reviewers only when an app that can is installed', async () => {
  let asked = [];
  const answering = isNative => wizard(['c', 'enter'], { multiselect: async () => ['claude'], confirm: async ({ message }) => { asked.push(message); return isNative; } });
  assert.equal(await install(answering(true), home), 0);
  assert.deepEqual(asked, []);
  assert.equal(json(config).options, undefined);
  fs.mkdirSync(path.join(home, '.t3'));
  asked = [];
  assert.equal(await install(answering(false), home), 0);
  assert.match(asked[0], /^In T3 Code, let your agent start the reviewers itself.*own settings and permissions instead of running isolated/);
  assert.equal(json(config).options, undefined, 'declining writes nothing');
  assert.equal(await install(answering(true), home), 0);
  assert.deepEqual(json(config).options, { nativeReviewers: true });
  assert.equal(await install(answering(false), home), 0);
  assert.deepEqual(json(config).options, { nativeReviewers: false }, 'and it can be turned off again');
});

test('a setup whose reviewers are all started by the agent installs without any reviewer CLI and says what it cannot do', async () => {
  removeClis('claude', 'codex');
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  let cancelled = null;
  const ui = wizard(['c', 'enter'], { multiselect: async () => ['claude'], select: async () => assert.fail('nothing to choose from'), cancel: message => { cancelled = message; } }), { notes } = ui;
  assert.equal(await install(ui, home), 1);
  assert.match(cancelled, /Install and sign in to/);
  write(config, JSON.stringify({ version: 'cross-agent-review.config.v1', lead, challenger: { ...lead, provider: 'amp', model: 'smart' } }));
  assert.equal(await install(ui, home), 0);
  assert.match(notes[''], /^Lead {10}cursor, started by your agent, composer$/m);
  assert.match(notes[''], /GitHub PR reviews will not run: review-main, review-debate/);
  assert.deepEqual(json(config).lead, lead);
});

/** Run a command in a real terminal with the system's `script`, sending the next keys each time its output shows a cue. */
function inTerminal(command, steps) {
  // Through cat, because Node's own pipes are sockets, which the macOS version refuses as its input.
  const inside = shellQuote(command);
  const pipeline = `${catTool} | ${scriptTool} ${process.platform === 'darwin' ? `-q /dev/null /bin/sh -c ${inside}` : `-qec ${inside} /dev/null`}`;
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', pipeline], { detached: true, cwd: home, env: { ...process.env, TERM: 'xterm', SHELL: '/bin/sh' } });
    let output = '', from = 0;
    const timer = setTimeout(() => { process.kill(-child.pid, 'SIGKILL'); reject(new Error(`no answer to ${JSON.stringify(steps[0])}:\n${output}`)); }, 60_000);
    child.stdout.on('data', data => {
      output += data;
      while (steps.length && output.indexOf(steps[0][0], from) >= 0) {
        from = output.length;
        child.stdin.write(steps.shift()[1]);
      }
      if (/exit \d/.test(output)) child.stdin.end();
    });
    child.on('error', reject);
    child.on('close', () => { clearTimeout(timer); resolve(output); });
  });
}

test('the settings screen opens in a terminal, saves, and gives the terminal back', { skip: !scriptTool && 'needs the script command' }, async () => {
  write(config, JSON.stringify(nativeCfg));
  const entry = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
  const [down, right, footer] = ['\x1b[B', '\x1b[C', 'q quit'];
  const output = await inTerminal(`"${process.execPath}" "${entry}" settings; echo "exit $?"; ${sttyTool} -a`, [
    [footer, down], [footer, down], [footer, down], [footer, '\r'], ['Lead model (Enter keeps', 'opus\n'], [footer, down], [footer, right + right], [footer, 's'],
  ]);
  assert.match(output, /Saved to .*config\.json\r?\nexit 0/);
  assert.deepEqual(json(config).lead, { cli: 'claude', model: 'opus', effort: 'medium' });
  assert.deepEqual(json(config).lanes, nativeCfg.lanes);
  const modes = output.slice(output.indexOf('exit 0'));
  for (const mode of ['icanon', 'echo', 'isig']) assert.match(modes, new RegExp(`(?<![-\\w])${mode}\\b`), `${mode} must be back on`);
  // Ctrl-C arrives as a key while the screen is open, and must not leave the terminal silent either.
  const cancelled = await inTerminal(`"${process.execPath}" "${entry}" settings; echo "exit $?"; ${sttyTool} -a`, [[footer, down], [footer, ' '], [footer, '\x03']]);
  assert.match(cancelled, /No settings changed\.\r?\nexit 0/);
  assert.match(cancelled.slice(cancelled.indexOf('exit 0')), /(?<![-\w])echo\b/);
  assert.equal(json(config).lead.cli, 'claude');
});

test('leaving the settings screen says so when only the project was switched', { skip: !scriptTool && 'needs the script command' }, async () => {
  write(config, JSON.stringify(nativeCfg));
  git(home, 'init', '-q');
  fs.mkdirSync(`${config}.debate-bak`);
  const [up, right, footer] = ['\x1b[A', '\x1b[C', 'q quit'];
  const output = await inTerminal(`"${process.execPath}" "${path.resolve('skills/cross-agent-review/scripts/debate.mjs')}" settings; echo "exit $?"`, [
    [footer, '\t'], [footer, up], [footer, right], [footer, up], [footer, right], [footer, 's'], ['nothing else was saved', 'q'], ['without saving', 'y'],
  ]);
  assert.match(output, /Reviews are off for this project now, but\s+nothing else was saved/);
  assert.match(output, /Reviews are off for .*\r?\nexit 0/);
  assert.doesNotMatch(output, /No settings changed/);
  assert.deepEqual(json(config), nativeCfg);
});

const [DOWN, RIGHT, TAB] = ['\x1b[B', '\x1b[C', '\t'];
/** Start the installer in a real terminal. Each step waits until the screen, or `cue`, was drawn again. */
const onScreen = steps => inTerminal(`"${process.execPath}" "${path.resolve('bin/cross-agent-review.mjs')}"; echo "exit $?"; ${sttyTool} -a`,
  steps.map(step => (Array.isArray(step) ? step : ['q cancel', step])));
const needsTerminal = { skip: !scriptTool && 'needs the script command' };

test('in a terminal, one screen chooses agents and reviewers, and its button installs', needsTerminal, async () => {
  const output = await onScreen([DOWN, ' ', DOWN, DOWN, DOWN, DOWN, DOWN, RIGHT, TAB, '\r']);
  assert.match(output, /Installed for Claude Code\.[\s\S]*exit 0/);
  assert.deepEqual([json(config).lead, json(config).challenger], [{ cli: 'codex' }, { cli: 'codex' }]);
  assert.equal(fs.existsSync(hooks), false, 'Codex was unticked, so it only reviews');
  assert.match(output.slice(output.indexOf('exit 0')), /(?<![-\w])echo\b/);
});

test('Enter on an agent goes to the button, and cancelling there installs nothing', needsTerminal, async () => {
  const output = await onScreen(['\r', RIGHT, RIGHT, '\r']);
  assert.match(output, /Cancelled\. No settings changed\./);
  assert.deepEqual([config, path.join(home, '.agents'), settings].filter(file => fs.existsSync(file)), []);
});

test('the details button lists the files and comes back, and opening the models keeps the choices', needsTerminal, async () => {
  const output = await onScreen([' ', TAB, RIGHT, '\r', ['Enter goes back', '\r'], '\x1b[A', '\r', ['Backup at usage limit', TAB], '\r']);
  assert.match(output, /Files to install or update:[\s\S]*~\/\.codex\/hooks\.json/);
  assert.match(output, /Asking your reviewer CLIs which models they have/);
  assert.match(output, /Installed for Codex\./);
  assert.equal(fs.existsSync(settings), false, 'Claude Code stayed unticked');
});

test('cancelling on the details page leaves the installer', needsTerminal, async () => {
  const output = await onScreen([TAB, RIGHT, '\r', ['Enter goes back', 'q']]);
  assert.match(output, /Cancelled\. No settings changed\./);
  assert.equal(fs.existsSync(target), false);
});

test('an update starts on the button that keeps everything, and an agent whose files cannot be changed is named', needsTerminal, async () => {
  applyInstall(plan({ hosts: ['claude'] }));
  const saved = read(config);
  const output = await onScreen(['\r']);
  assert.match(output, /› Keep my settings and update/);
  assert.match(output, /Installed for Claude Code\./);
  assert.equal(read(config), saved);
  write(toml, 'sandbox_workspace_write = { writable_roots = ["/work"] }\n');
  const refused = await onScreen([TAB, DOWN, ' ', TAB, '\r', ['Cannot preserve this inline', '\x03']]);
  assert.match(refused, /Codex: Cannot preserve this inline/);
  assert.match(refused, /Cancelled\. No settings changed\./);
  assert.equal(fs.existsSync(hooks), false);
});

test('moving from cross-debate keeps a judge that repeats a reviewer, and says which of two settings files counts', needsTerminal, async () => {
  const old = path.join(home, '.agents/skills/cross-debate'), legacyConfig = path.join(home, '.config/cross-debate/config.json');
  write(path.join(old, 'SKILL.md'), 'name: cross-debate\n');
  write(path.join(old, 'scripts/debate.mjs'), '');
  write(path.join(old, 'scripts/lib/common.mjs'), "'debate.run.v1'");
  const saved = { version: nativeCfg.version, lead: { cli: 'claude' }, challenger: { cli: 'codex' }, judge: { cli: 'claude' } };
  write(config, JSON.stringify(saved));
  write(legacyConfig, JSON.stringify(nativeCfg));
  const output = await onScreen(['\r']);
  const words = output.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').replace(/\s+/g, ' ');
  assert.match(words, /This moves cross-debate to its new name/);
  assert.match(words, /Reviewers come from ~\/\.config\/cross-agent-review\/config\.json\. The older ~\/\.config\/cross-debate\/config\.json is not used\./);
  assert.match(output, /exit 0/);
  assert.deepEqual([json(config), fs.existsSync(target), fs.existsSync(old)], [saved, true, false]);
});

test('unticking an agent on the screen removes it, and uninstall asks before it removes the rest', needsTerminal, async () => {
  applyInstall(plan());
  const output = await onScreen([TAB, DOWN, ' ', TAB, ['Save and update', '\r']]);
  assert.match(output, /Codex .*will be removed/);
  assert.match(output, /Installed for Claude Code\.\s+Restart Claude Code to load it\.\s+Removed from Codex\. Restart Codex too\./);
  assert.deepEqual([read(hooks).includes('debate.mjs'), read(settings).includes('debate.mjs')], [false, true]);
  const run = answer => inTerminal(`"${process.execPath}" "${path.resolve('bin/cross-agent-review.mjs')}" uninstall; echo "exit $?"`, [['[y/N]', answer]]);
  assert.match(await run('\n'), /Cancelled\. Nothing was removed\.\s+exit 0/);
  assert.equal(fs.existsSync(target), true);
  assert.match(await run('y\n'), /Delete {2}~\/\.agents\/skills\/cross-agent-review[^]*Uninstalled[^]*Restart Claude Code\.\s+exit 0/);
  assert.deepEqual([fs.existsSync(target), read(settings).includes('debate.mjs'), fs.existsSync(config)], [false, false, true]);
});

test('keys pressed while the model lists load change nothing on the screen', needsTerminal, async () => {
  // Says when it was asked, and handles --no-session-persistence itself, which the helper would otherwise answer at once.
  addClis({ claude: '#!/bin/sh\ncase "$*" in *--no-session-persistence*) printf asked > /dev/tty; /bin/sleep 1 ;; esac\nexit 99\n' });
  write(config, JSON.stringify({ ...nativeCfg, lanes: { 'plan-main-claude': { cli: 'agy' } } }));
  // The refused installation has already waited for an answer once, so this is the second time.
  const output = await onScreen([TAB, '\r', ['agy is not on PATH', '\x1b[A'], '\r', ['asked', '\r\r'], ['Backup at usage limit', '\x03']]);
  assert.doesNotMatch(output, /Lead model \(Enter keeps/);
  assert.match(output, /Cancelled\. No settings changed\./);
  assert.match(output.slice(output.indexOf('exit 0')), /(?<![-\w])echo\b/);
});

test('typing no on the update button changes nothing', needsTerminal, async () => {
  applyInstall(plan({ hosts: ['claude'] }));
  write(settings, read(settings).replace(' Stop', ' OldStop'));
  const before = [read(config), read(settings)];
  const output = await onScreen(['no\r']);
  assert.match(output, /› Keep my settings and update[^]*Cancelled\. No settings changed\./);
  assert.deepEqual([read(config), read(settings)], before);
});

test('the screen says how to fix a reviewer named under lanes, and when pull requests cannot be reviewed', needsTerminal, async () => {
  write(config, JSON.stringify({ ...nativeCfg, lanes: { 'plan-main-claude': { cli: 'agy' } } }));
  assert.match(await onScreen([TAB, '\r', ['To change plan-main-claude, edit', '\x03']]), /agy is not on PATH/);
  const native = provider => ({ cli: 'native', provider, model: 'm' });
  write(config, JSON.stringify({ version: nativeCfg.version, lead: native('claude'), challenger: native('codex') }));
  assert.match(await onScreen([TAB, '\r']), /Next[^]*GitHub PR reviews will not run: review-main, review-debate/);
});

test('a kept reviewer whose program is gone is marked, and stops the installation', needsTerminal, async () => {
  write(config, JSON.stringify(nativeCfg));
  removeClis('codex');
  const output = await onScreen([TAB, '\r', ['codex is not on PATH', 'q']]);
  assert.match(output, /Codex.*program not found/);
  assert.equal(fs.existsSync(target), false);
});
