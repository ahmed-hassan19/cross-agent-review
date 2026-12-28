import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, enterText, expand, render, settingsRows, update } from '../skills/cross-agent-review/scripts/lib/settings-screen.mjs';

const version = 'cross-agent-review.config.v1';
const pair = { version, lead: { cli: 'claude', effort: 'high' }, challenger: { cli: 'codex' } };
const host = (id, label, extra = {}) => ({ id, label, note: 'automatic reviews', isAvailable: true, isInstalled: false, ...extra });
const hosts = [host('claude', 'Claude Code'), host('codex', 'Codex'), host('opencode', 'OpenCode', { isAvailable: false, note: 'not installed' }),
  host('cursor', 'Cursor (experimental)', { note: 'settings found, but not the program' }), host('agy', 'Antigravity (experimental)'), host('other', 'Another agent', { note: 'reviews when you ask' })];
const open = ({ config = { version }, clis = ['claude', 'codex'], agents = ['claude', 'codex'], isUpdate = false, list = hosts } = {}) =>
  createState({ config, clis, agents, installer: { version: '9.9.9', isUpdate, hosts: list, notes: () => ['Runs in every Git project.'] } });
const press = (state, ...keys) => keys.reduce(update, state);
const rowAt = state => settingsRows(state)[state.row].id;
const on = (state, id, ...keys) => press({ ...state, row: settingsRows(state).findIndex(row => row.id === id) }, ...keys);
const choose = (state, mode) => on(state, `mode.${mode}`, 'enter');
const reviewers = ({ config }) => [config.mode ?? 'pair', config.lead?.cli, config.challenger?.cli, config.judge?.cli].filter(Boolean);
const text = state => render(state, { color: false }).lines.join('\n');

test('a new user starts on the first agent, and an existing one on the button that keeps everything', () => {
  assert.equal(rowAt(open()), 'host.claude');
  assert.deepEqual(reviewers(open()), ['pair', 'claude', 'codex']);
  const update_ = open({ config: pair, isUpdate: true });
  assert.equal(rowAt(update_), 'save');
  assert.match(text(update_), /› Keep my settings and update/);
  assert.equal(press(update_, 'enter').done, 'save');
  assert.deepEqual(update_.config, pair);
  assert.match(text(on(update_, 'lead.cli', 'right')), /\[ Save and update \]/);
});

test('Enter never installs from an agent or a reviewer, only from the button', () => {
  for (const id of ['host.claude', 'mode.pair', 'lead.cli']) {
    const state = on(open(), id, 'enter');
    assert.deepEqual([rowAt(state), state.done], ['save', null], id);
  }
  for (const key of ['s', 'y', 'n', 'o']) assert.equal(press(open(), key).done, null, key);
  assert.equal(on(open(), 'save', 'enter').done, 'save');
  assert.equal(on(open(), 'quit', 'enter').done, 'quit');
});

test('a typed answer is read as a whole, and only yes goes on', () => {
  const updating = open({ config: pair, isUpdate: true });
  const typed = (state, word) => press(state, ...word, 'enter');
  assert.equal(press(updating, 'q').done, 'quit');
  for (const word of ['no', 'NO', 'n', 'cancel']) assert.equal(typed(updating, word).done, 'quit', word);
  for (const word of ['yes', 'y']) assert.equal(typed(updating, word).done, 'save', word);
  for (const word of ['later', 'why', 'exit', 'nope', 'install', '\u{1F44E}']) {
    assert.equal(typed(updating, word).done, null, `${word}, and its Enter is no answer`);
    assert.equal(press(typed(updating, word), 'enter').done, 'save', `${word}, and the next Enter is one again`);
  }
  assert.match(press(updating, 'n', 'o').message, /"no".*cancel/);
  assert.equal(press(updating, 'n', 'o', 'up', 'down', 'enter').done, 'save', 'moving on with the arrows forgets the word');
  assert.deepEqual([rowAt(typed(open(), 'yes')), typed(open(), 'no').done], ['save', 'quit']);
});

test('Space ticks an agent, one that is not installed is skipped, and none ticked cannot be installed', () => {
  assert.deepEqual(on(open(), 'host.codex', ' ').agents, ['claude']);
  assert.deepEqual(on(open(), 'host.codex', ' ', ' ').agents, ['claude', 'codex'], 'and back, in the same order');
  assert.deepEqual(on(open(), 'host.codex', 'right', 'left', 'left').agents, ['claude', 'codex'], 'the arrows never tick');
  assert.equal(rowAt(on(open(), 'host.codex', 'down')), 'host.cursor');
  const none = press(on(on(open(), 'host.codex', ' '), 'host.claude', ' '), 'enter', 'enter');
  assert.deepEqual([none.done, none.message, rowAt(none)], [null, 'Tick at least one agent first.', 'host.claude']);
});

test('unticking an agent that is set up says that it will be removed, and none left points to uninstall', () => {
  const list = hosts.map(entry => ({ ...entry, isInstalled: ['claude', 'codex'].includes(entry.id) }));
  const updating = open({ list, config: pair, isUpdate: true });
  const without = on(updating, 'host.codex', ' ');
  assert.match(text(without), /\[ \] Codex +will be removed\n/);
  assert.match(text(without), /\[ Save and update \]/);
  assert.match(text(on(without, 'host.codex', ' ')), /\[x\] Codex +automatic reviews\n[^]*\[ Keep my settings and update \]/);
  assert.match(text(open()), /\[ \] Cursor \(experimental\) +settings found/, 'one that was never set up has nothing to remove');
  assert.match(on(on(without, 'host.claude', ' '), 'save', 'enter').message, /Tick at least one agent first\..* cross-agent-review uninstall$/);
});

test('the number of reviewers comes first, each choice with what it is for, and decides which reviewers follow', () => {
  const list = state => text(state).slice(text(state).indexOf('How many reviewers')).replace(/› /, '  ');
  assert.match(list(open()), /\n {2}\( \) One reviewer \(uses the least quota\)\n {2}\(x\) Two reviewers \(recommended, .*\)\n {2}\( \) Two reviewers and a judge \(.*\)\n\n +Lead .*\n +Challenger .*\n +Models/);
  assert.match(list(choose(open(), 'single')), /\(x\) One [^]*\n\n +Solo reviewer .*\n +Models/);
  assert.match(list(choose(open(), 'judge')), /\(x\) Two reviewers and a judge .*\n\n +Lead .*\n +Challenger .*\n +Judge /);
  assert.deepEqual(reviewers(on(open(), 'mode.pair', 'up', 'down', 'down', 'right')), ['pair', 'claude', 'codex'], 'moving over them chooses nothing');
});

test('only agents that can be ticked have a box', () => {
  assert.match(text(open()), /\[x\] Codex .*\n {6}OpenCode +not installed\n {2}\[ \] Cursor/);
});

test('one reviewer that nobody chose is never the first agent, also after the agents change', () => {
  const single = choose(open({ agents: ['claude'] }), 'single');
  assert.deepEqual(reviewers(single), ['single', 'codex']);
  const both = on(single, 'host.codex', ' ');
  assert.deepEqual(reviewers(on(both, 'host.claude', ' ')), ['single', 'claude'], 'now only Codex is ticked');
  const chosen = on(on(single, 'lead.cli', 'right'), 'host.codex', ' ');
  assert.deepEqual(reviewers(chosen), ['single', 'claude'], 'a reviewer somebody chose stays');
  assert.deepEqual(on(open({ config: { ...pair, mode: 'single' }, isUpdate: true }), 'host.agy', ' ').config, { ...pair, mode: 'single' });
});

test('a computer with one CLI starts with one reviewer', () => {
  assert.deepEqual(reviewers(open({ clis: ['claude'], agents: ['claude'] })), ['single', 'claude']);
  assert.match(text(open({ clis: ['claude'], agents: ['claude'] })), /it reviews its own work/);
  const lanes = Object.fromEntries(['review-main', 'review-debate', 'plan-main', 'plan-debate'].map(lane => [lane, { cli: 'claude' }]));
  assert.deepEqual(open({ clis: ['claude'], config: { version, lanes } }).config, { version, lanes }, 'settings that are there stay');
});

test('OpenCode as a reviewer asks for its model on the short list', () => {
  const state = open({ clis: ['claude', 'opencode'] });
  const asked = press(state, 'enter', 'enter');
  assert.deepEqual([rowAt(asked), asked.done], ['challenger.model', null]);
  assert.match(asked.message, /OpenCode has no default model/);
  assert.equal(press(enterText(press(asked, 'enter'), 'acme/big'), '\t', 'enter').done, 'save');
});

test('models and effort open on request, and a judge that needs one leads there', () => {
  assert.ok(!settingsRows(open()).some(row => /model|effort|backup/.test(row.id)));
  assert.equal(on(open(), 'more', 'enter').done, 'expand');
  const choices = { catalogs: { claude: ['claude-opus-9', 'claude-haiku-9'] }, apps: [] };
  const all = expand(on(open(), 'more', 'enter'), choices);
  assert.equal(rowAt(all), 'lead.model');
  assert.deepEqual(all.agents, ['claude', 'codex']);
  const judge = press(on(choose(open(), 'judge'), 'judge.cli', 'right'), '\t', 'enter');
  assert.deepEqual([rowAt(judge), judge.message], ['more', 'Choose another model for the Judge: the Lead already uses this one.']);
  const models = expand(judge, choices);
  assert.equal(rowAt(models), 'judge.model');
  assert.equal(press(models, 'right', '\t', 'enter').done, 'save');
});

test('models open on a row that exists when the reviewers are only named under lanes', () => {
  const lanes = Object.fromEntries(['review-main', 'review-debate', 'plan-main', 'plan-debate'].map(lane => [lane, { cli: 'codex' }]));
  const all = expand(on(open({ config: { version, lanes } }), 'more', 'enter'), { catalogs: {}, apps: [] });
  assert.equal(rowAt(all), 'lead.cli');
  assert.match(text(all), /› Reviewer/);
});

test('an OpenCode reviewer without a model does not outlive the number of reviewers it was for', () => {
  const clis = ['claude', 'codex', 'opencode'];
  const single = choose(on(open({ clis }), 'challenger.cli', 'right'), 'single');
  assert.equal(on(single, 'save', 'enter').done, 'save');
  const judge = choose(open({ clis }), 'judge');
  const half = on({ ...judge, config: { ...judge.config, judge: { cli: 'opencode' } } }, 'judge.cli');
  assert.equal(on(choose(half, 'pair'), 'save', 'enter').done, 'save');
});

test('a judge that already repeats a reviewer is kept with a warning, and only a new one is refused', () => {
  const saved = { ...pair, judge: { cli: 'claude' } };
  const state = open({ config: saved, isUpdate: true });
  assert.match(text(state).replace(/\s+/g, ' '), /The judge uses the same model as the Lead/);
  assert.equal(press(state, 'enter').done, 'save');
  assert.match(on(on(state, 'judge.cli', 'right'), 'save', 'enter').message, /Choose another model for the Judge: the Challenger/);
});

test('trying OpenCode for a saved reviewer and dropping it brings the saved one back', () => {
  const saved = { ...pair, challenger: { cli: 'codex', effort: 'high', fallbacks: ['docs'] }, lanes: { docs: { cli: 'claude' } } };
  const state = on(open({ config: saved, isUpdate: true, clis: ['claude', 'codex', 'opencode'] }), 'challenger.cli', 'right');
  assert.deepEqual(state.config.challenger, { cli: 'opencode', fallbacks: ['docs'] });
  assert.deepEqual(choose(state, 'single').config, { ...saved, mode: 'single' });
  assert.deepEqual(choose(choose(state, 'single'), 'pair').config, saved);
});

test('the short list fits an 80 by 24 terminal, also with a judge', () => {
  const state = choose(open({ clis: ['claude', 'codex', 'agy'] }), 'judge');
  assert.deepEqual(reviewers(state), ['pair', 'claude', 'codex', 'agy'].map((name, i) => (i ? name : state.config.mode ?? 'pair')));
  const { lines } = render(state, { color: false, columns: 80 });
  assert.ok(lines.length <= 24, `${lines.length} lines, and the empty one under the title goes when there is no room`);
  assert.equal(lines[1], '');
  assert.deepEqual(lines.filter(line => line.length > 79), []);
});
