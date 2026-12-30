// settings-screen.mjs — the settings as rows you move through with the arrow keys, also shown by the installer with the
// agents to install for. `update` and `render` are pure; `runScreen` connects them to the terminal, and the caller
// decides what saving means.
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { AGY_MODEL_EFFORT, CLAUDE_EFFORT, ROLE_LANES, isSameReviewer, materializeConfig, modeOf, parseConfigDocument, rolesOf, validateReviewerSpec, withMode } from './config.mjs';
import { planBaseLanes, planLaneNames } from './common.mjs';
import { agyEfforts, modelMenu } from './model-catalog.mjs';
import { readKey, readLine, withRawMode } from './prompt.mjs';
import { HOST_LABELS, MODE_OPTIONS, MODE_QUESTION, REVIEWER_LABELS, proposeDefaultConfig, reviewerWarnings } from '../setup.mjs';

const ROLES = { lead: 'Lead', challenger: 'Challenger', judge: 'Judge' };
const DEFAULT = 'default';
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const NOT_ISOLATED = 'These reviewers use your own settings and permissions, and are not isolated.';
const ASKING = 'Asking your reviewer CLIs which models they have...';
const AGENTS = 'Your agents';
const GROUP_NOTES = { [AGENTS]: 'the ones you write code with' };
const SOLO = 'Solo reviewer';
const NO = /^(n|no|cancel)$/, YES = /^(y|yes)$/;
const plain = name => name.replace(' (experimental)', '');
/** The end of a long path, so that the label it is in leaves room for the values. */
const short = file => (file.length > 19 ? `…${file.slice(-18)}` : file);
const tilde = file => (file.startsWith(`${os.homedir()}/`) ? `~${file.slice(os.homedir().length)}` : file);

/**
 * `project` is { path, enabled } or null outside Git. `agents` are the ones reviews are for. `installer` is what only the
 * installer shows: { version, isUpdate, hosts: [{ id, label, note, isAvailable, isInstalled }], notes: state => lines }.
 */
export function createState({ config, clis, catalogs = {}, apps = [], agents = [], project = null, installer = null }) {
  const state = { saved: config, config, clis, catalogs, apps, agents, filled: {}, project, reviewProject: project?.enabled,
    followsOther: backupOf(config) === 'other',
    installer, isExpanded: !installer, row: 0, typing: false, word: '', confirmQuit: false, message: '', done: null };
  if (!installer) return { ...state, row: settingsRows(state).findIndex(row => row.isRadio && row.value) };
  // Nobody chose two reviewers yet, and with one CLI both would be the same model.
  const isNew = Object.keys(config).every(key => key === 'version');
  const mode = isNew && clis.length === 1 ? 'single' : modeOf(config);
  const filled = { ...withChosenMode(state, mode), message: '' };
  return installer.isUpdate ? { ...filled, row: firstButton(filled) } : { ...filled, row: nextRow(settingsRows(filled), -1, 1) };
}
/** The rows that the installer leaves out until somebody asks for them, with the models each CLI has. */
export function expand(state, { catalogs, apps }) {
  const next = { ...state, catalogs, apps, isExpanded: true, message: '' };
  const ids = settingsRows(next).map(row => row.id), [, id] = problem(next) ?? [];
  // A Lead that is only named under `lanes` has no model row.
  return { ...next, row: ids.indexOf([id, 'lead.model', 'lead.cli'].find(wanted => ids.includes(wanted))) };
}
export const projectChanged = state => Boolean(state.project) && state.reviewProject !== state.project.enabled;
export const configChanged = state => !isDeepStrictEqual(state.config, state.saved);

// ---------- values ----------

/** Each CLI's backup is the other role's reviewer. Null when that is no backup, or cannot run in the background. */
function otherReviewer(config) {
  const { lead, challenger } = config;
  if (modeOf(config) === 'single' || !lead || !challenger || lead.cli === challenger.cli || [lead.cli, challenger.cli].includes('native')) return null;
  const spec = ({ fallbacks, ...rest }) => rest;
  return { [lead.cli]: [spec(challenger)], [challenger.cli]: [spec(lead)] };
}
function backupOf(config) {
  if (!Object.keys(config.fallbackByCli ?? {}).length) return 'none';
  return isDeepStrictEqual(config.fallbackByCli, otherReviewer(config)) ? 'other' : 'custom';
}
function withBackup({ fallbackByCli, ...config }, backup) {
  return backup ? { ...config, fallbackByCli: backup } : config;
}
function withReviewer(state, role, spec) {
  const config = { ...state.config, [role]: spec };
  // A backup that follows the other reviewer keeps following it, also after a pair that cannot have one; one written by
  // hand stays as it is.
  return { ...state, config: state.followsOther ? withBackup(config, otherReviewer(config)) : config };
}
const needsModel = spec => spec?.cli === 'opencode' && !spec.model;
/**
 * Another mode fills the roles it misses. A role that only an earlier mode filled in goes again unless somebody changed
 * it, so that going back leaves the file as it was.
 */
function withChosenMode(state, mode) {
  // A role whose row goes away while it still needs a model could never be saved, so it is again what the file says.
  const kept = (role, spec) => (role in ROLES && !rolesOf(mode).includes(role) && needsModel(spec) ? state.saved[role] : spec);
  const before = Object.fromEntries(Object.entries(state.config).filter(([role, spec]) => !isDeepStrictEqual(spec, state.filled[role]))
    .map(([role, spec]) => [role, kept(role, spec)]).filter(([, spec]) => spec !== undefined));
  // Without a reviewer CLI there is nothing to propose; the role stays empty and blocks saving.
  const { config: proposed, templates } = state.clis.length ? proposeDefaultConfig(state.clis, before, { mode, agent: state.agents[0] }) : { config: withMode(before, mode), templates: {} };
  // OpenCode has no default model, so its row asks for one.
  const open = Object.fromEntries(Object.keys(templates).map(role => [role, { cli: 'opencode' }]));
  const config = { ...proposed, ...open, ...(mode === state.saved.mode ? { mode } : {}) };
  const filled = Object.fromEntries(Object.entries(config).filter(([role]) => role in ROLES && !before[role]));
  return { ...state, filled, message: '', config: state.followsOther ? withBackup(config, otherReviewer(config)) : config };
}
/** Which agents reviews are for. One reviewer that nobody chose is picked again, because it should not be the agent itself. */
function withAgent(state, id, isOn) {
  const agents = state.installer.hosts.map(host => host.id).filter(host => (host === id ? isOn : state.agents.includes(host)));
  const next = { ...state, agents };
  return modeOf(state.config) === 'single' && Object.keys(state.filled).length ? withChosenMode(next, 'single') : next;
}
/** Going back to what the file says leaves the file as it was, instead of spelling out the default. */
function withOption(state, key, value, byDefault) {
  const { [key]: _, ...options } = state.config.options ?? {};
  if (value !== byDefault || state.saved.options?.[key] !== undefined) options[key] = value;
  const { options: __, ...config } = state.config;
  return { ...state, config: Object.keys(options).length || state.saved.options ? { ...config, options } : config };
}

// ---------- rows ----------

function reviewerRows(state, role) {
  const spec = state.config[role] ?? {}, started = state.saved[role];
  const { cli } = spec, catalog = state.catalogs[cli] ?? [];
  const nativeOnly = cli === 'native', typedOnly = nativeOnly || cli === 'opencode';
  const unique = values => [...new Set(values.filter(Boolean))];
  const known = started?.cli === cli ? started : {};
  const listed = cli === 'agy' ? agyEfforts(catalog, spec.model) : null;
  const unsupported = listed?.length ? `${spec.model} supports ${listed.join(', ')}.` : `${spec.model} has no effort setting.`;
  const change = (field, value) => {
    const next = { ...spec, [field]: value };
    if (value === DEFAULT) delete next[field];
    if (cli === 'agy' && field === 'model') {
      const efforts = agyEfforts(catalog, next.model);
      if (AGY_MODEL_EFFORT.test(next.model ?? '') || (efforts && !efforts.includes(next.effort))) delete next.effort;
    }
    return next;
  };
  const field = (name, label, options, unset) => ({
    id: `${role}.${name}`, label, options, value: spec[name] ?? DEFAULT, text: value => (value === DEFAULT ? unset : value),
    set: (current, value) => withReviewer(current, role, change(name, value)),
    typed: value => (name === 'effort' && listed && value !== DEFAULT && !listed.includes(value) ? unsupported : validateReviewerSpec(change(name, value), role, ROLES[role])),
  });
  const reviewer = {
    id: `${role}.cli`, label: 'Reviewer', value: cli, options: unique([...state.clis, started?.cli, cli]),
    text: value => (!value ? (role === 'judge' && state.config.lanes?.['review-final'] ? 'set in config.json' : 'not set') : value === 'native' ? `started by your agent (${(spec.cli === 'native' ? spec : started).provider})` : REVIEWER_LABELS[value]),
    // The model and effort belong to the CLI, so they go with it, and come back with the one the file has.
    set: (current, value) => withReviewer(current, role, value === started?.cli ? started : { cli: value, ...(spec.fallbacks ? { fallbacks: spec.fallbacks } : {}) }),
  };
  if (!cli) return [reviewer];
  const models = typedOnly ? [] : modelMenu(cli, catalog).map(option => option.value).filter(value => value !== 'other');
  const efforts = cli === 'opencode' ? [] : cli === 'claude' ? CLAUDE_EFFORT : listed ?? EFFORTS;
  const dial = cli === 'opencode' ? 'variant' : 'effort';
  return [
    reviewer,
    field('model', 'Model', unique([...models, known.model, spec.model]), typedOnly ? 'press Enter to type provider/model' : 'CLI default'),
    field(dial, cli === 'opencode' ? 'Variant' : 'Effort', unique([DEFAULT, ...efforts, listed ? null : known[dial], spec[dial]]), nativeOnly ? 'default' : 'CLI default'),
  ];
}

const hostRows = ({ installer, agents }) => (installer?.hosts ?? []).map(({ id, label, note, isAvailable, isInstalled }) => ({
  id: `host.${id}`, group: AGENTS, label, note: isInstalled && !agents.includes(id) ? 'will be removed' : note, isCheck: true, isDisabled: !isAvailable, value: agents.includes(id), options: [true, false],
  set: (current, isOn) => withAgent(current, id, isOn),
}));
const removesAgent = ({ installer, agents }) => installer.hosts.some(({ id, isInstalled }) => isInstalled && !agents.includes(id));

/** What the installer shows of a reviewer: which CLI, and for OpenCode the model, which has to be typed. */
function shortReviewerRows(state, role) {
  const [reviewer, model] = reviewerRows(state, role), { cli, ...spec } = state.config[role] ?? {};
  const isMissing = cli && cli !== 'native' && !state.clis.includes(cli);
  const note = isMissing ? 'program not found' : [spec.model, spec.effort ?? spec.variant].filter(Boolean).join(', ') || (cli === 'opencode' ? '' : 'CLI default');
  const name = modeOf(state.config) === 'single' ? SOLO : ROLES[role];
  return [{ ...reviewer, label: name, note: cli ? note : '' }, ...(cli === 'opencode' ? [{ ...model, label: `${name} model` }] : [])];
}

function buttonRows(state) {
  const { installer } = state, press = done => current => ({ ...current, done });
  const buttons = installer ? [
    ['save', !installer.isUpdate ? 'Install' : configChanged(state) || removesAgent(state) ? 'Save and update' : 'Keep my settings and update', save],
    ['details', 'Details', press('details')], ['quit', 'Cancel', press('quit')],
  ] : [['save', 'Save', save], ['quit', 'Quit', quit]];
  return buttons.map(([id, label, run]) => ({ id, label, press: run, isButton: true, options: [] }));
}

export function settingsRows(state) {
  if (state.isExpanded) return [...hostRows(state), ...allSettings(state), ...buttonRows(state)];
  return [
    ...hostRows(state),
    ...modeRows(state),
    ...[...rolesOf(modeOf(state.config)).flatMap(role => shortReviewerRows(state, role)),
      { id: 'more', label: 'Models, effort and more', text: () => 'press Enter', options: [], press: current => ({ ...current, message: ASKING, done: 'expand' }) },
    ].map(row => ({ ...row, group: '' })),
    ...buttonRows(state),
  ];
}

const modeRows = ({ config }) => MODE_OPTIONS.map(({ value, label, hint }) => ({
  id: `mode.${value}`, group: MODE_QUESTION, label, hint, isRadio: true, value: modeOf(config) === value, options: [], set: current => withChosenMode(current, value),
}));

function allSettings(state) {
  const { config } = state, mode = modeOf(config);
  const toggle = (id, label, value, set) => ({ id, label, value, options: [true, false], text: on => (on ? 'on' : 'off'), set });
  const apps = state.apps.join(' and ');
  const backup = backupOf(config);
  return [
    ...modeRows(state),
    ...rolesOf(mode).flatMap(role => reviewerRows(state, role).map(row => ({ ...row, group: mode === 'single' ? SOLO : ROLES[role] }))),
    ...[
      {
        id: 'backup', label: 'Backup at usage limit', value: backup,
        options: ['none', ...(otherReviewer(config) ? ['other'] : []), ...(backupOf(state.saved) === 'custom' || backup === 'custom' ? ['custom'] : [])],
        text: value => ({ none: 'No backup', other: 'the other reviewer', custom: 'custom, set in config.json' })[value],
        set: (current, value) => ({ ...current, followsOther: value === 'other', config: withBackup(config, { none: null, other: otherReviewer(config), custom: state.saved.fallbackByCli }[value]) }),
      },
      toggle('web', 'Check facts online', config.options?.webLookup !== false, (current, on) => withOption(current, 'webLookup', on, true)),
      ...(apps ? [toggle('native', `Watch reviewers in ${apps}`, config.options?.nativeReviewers === true,
        (current, on) => ({ ...withOption(current, 'nativeReviewers', on, false), message: on ? NOT_ISOLATED : '' }))] : []),
      ...(state.project ? [toggle('project', `Auto-review ${short(tilde(state.project.path))}`, state.reviewProject, (current, on) => ({ ...current, reviewProject: on }))] : []),
    ].map(row => ({ ...row, group: 'Everything else' })),
  ];
}

/** Which reviews do not use the reviewers above, because `lanes` names others for them. */
export function laneNotes(config) {
  if (!config.lanes) return [];
  const { mode, lanes } = materializeConfig(config);
  const { lanes: rows } = materializeConfig({ ...config, mode, lanes: undefined });
  const describe = lane => (lane ? [lane.provider ?? REVIEWER_LABELS[lane.implementer], lane.model].filter(Boolean).join(' ') : 'nobody');
  const note = (what, names, from) => (names.some((name, i) => !isDeepStrictEqual(lanes[name], rows[from[i]]))
    ? [`${what} use ${names.map(name => describe(lanes[name])).join(' and ')}, set in config.json`] : []);
  const plans = planBaseLanes(mode), code = ['review-main', 'review-debate'].slice(0, plans.length);
  const disputes = mode !== 'judge' ? [] : isDeepStrictEqual(lanes['review-final'], lanes['plan-judge']) ? [['Disputes', 'review-final']] : [['Code disputes', 'review-final'], ['Plan disputes', 'plan-judge']];
  return [
    ...note('Code reviews', code, code),
    ...note('Plans', plans, plans),
    ...disputes.flatMap(([what, lane]) => note(what, [lane], [lane])),
    ...Object.entries(HOST_LABELS).flatMap(([host, label]) => {
      const names = planLaneNames(host, { lanes, mode });
      return isDeepStrictEqual(names, plans) ? [] : note(`Plans on ${plain(label)}`, names, plans);
    }),
  ];
}

/** The reviewer whose model the judge repeats. One written by hand under `lanes` only gets a warning, so that other settings can still be saved. */
function repeatedByJudge(config) {
  const { mode, lanes } = materializeConfig(config);
  return mode === 'judge' && !config.lanes?.['review-final'] ? ['lead', 'challenger'].find(role => isSameReviewer(lanes[ROLE_LANES[role][0]], lanes['review-final'])) : undefined;
}

/** Why the settings cannot be saved yet, as [message, the row to change], or null. */
function problem({ config, saved, installer, agents }) {
  if (installer && !agents.length) return [`Tick at least one agent first.${installer.isUpdate ? ' To remove all of it, cancel and run: npx --yes cross-agent-review uninstall' : ''}`, `host.${installer.hosts.find(host => host.isAvailable).id}`];
  const { mode, lanes } = materializeConfig(config);
  const missing = rolesOf(mode).find(role => ROLE_LANES[role].some(lane => !lanes[lane]));
  if (missing) return [mode === 'single' ? 'Choose a reviewer first.' : `Choose a reviewer for ${ROLES[missing]} first.`, `${missing}.cli`];
  const open = rolesOf(mode).find(role => needsModel(config[role]));
  if (open) return ['OpenCode has no default model. Press Enter and type one, as provider/model.', `${open}.model`];
  const parsed = parseConfigDocument(JSON.stringify(config), 'settings');
  if (!parsed.ok) return [parsed.error.replace(/^settings: /, '')];
  // One that the file already has only gets the warning, so that an update and other changes still work.
  const isSaved = modeOf(saved) === 'judge' && Object.keys(ROLES).every(role => isDeepStrictEqual(config[role], saved[role]));
  const repeated = isSaved ? undefined : repeatedByJudge(config);
  return repeated ? [`Choose another model for the Judge: the ${ROLES[repeated]} already uses this one.`, 'judge.model'] : null;
}

// ---------- keys ----------

const firstButton = state => settingsRows(state).findIndex(row => row.isButton);
/** The next row that can be used. The buttons are one line, so leaving one leaves them all. */
function nextRow(rows, from, by) {
  let at = from;
  do at = (at + by + rows.length) % rows.length; while (rows[at].isDisabled || (rows[at].isButton && at !== rows.findIndex(row => row.isButton)));
  return at;
}
function save(state) {
  const [message, id] = problem(state) ?? [];
  if (!message) return { ...state, done: 'save' };
  // A row that is not shown yet is behind the last one of the short list.
  const row = settingsRows(state).findIndex(candidate => candidate.id === id || (!state.isExpanded && candidate.id === 'more'));
  return { ...state, message, row: row < 0 ? state.row : row };
}
function quit(state) {
  if (!state.installer && (configChanged(state) || projectChanged(state))) return { ...state, confirmQuit: true, message: 'Leave without saving? y/n' };
  return { ...state, done: 'quit' };
}

/**
 * In the installer, letters that are no shortcut are an answer somebody types, which lasts until Enter. So "no" never
 * ends on a button that installs, and neither does a word nobody expected. Returns null for keys that are no part of one.
 */
function typeAnswer(state, key) {
  const isShortcut = key === '\t' || key === ' ' || key === 'q';
  if ([...key].length === 1 && (state.word ? key !== '\t' : !isShortcut)) {
    const word = state.word + key.toLowerCase();
    return { ...state, word, message: `"${word}": press Enter to ${NO.test(word) ? 'cancel' : YES.test(word) ? 'go on' : 'clear it'}.` };
  }
  if (key !== 'enter' || !state.word || YES.test(state.word)) return null;
  return NO.test(state.word) ? { ...state, done: 'quit' } : { ...state, word: '', message: 'Choose with the arrow keys, then press Enter.' };
}

export function update(state, key) {
  if (key === 'cancel') return { ...state, done: 'quit' };
  if (state.confirmQuit) return key === 'y' ? { ...state, done: 'quit' } : { ...state, confirmQuit: false, message: '' };
  const answered = state.installer && typeAnswer(state, key);
  if (answered) return answered;
  const next = { ...state, word: '', message: '' };
  const rows = settingsRows(state), row = rows[state.row];
  const changeTo = (value) => {
    const changed = row.set(next, value);
    return backupOf(state.config) === 'other' && backupOf(changed.config) === 'none' && row.id !== 'backup'
      ? { ...changed, message: 'Backup is off now: the other reviewer can no longer step in.' } : changed;
  };
  const step = by => {
    if (row.options.length < 2 && row.options[0] === row.value) return { ...next, message: row.typed ? 'Press Enter to type another value.' : 'There is no other choice here.' };
    const at = row.options.indexOf(row.value);
    return changeTo(row.options[at < 0 ? 0 : (at + by + row.options.length) % row.options.length]);
  };
  const button = firstButton(state);
  if (key === 'up' || key === 'down') return { ...next, row: nextRow(rows, row.isButton && key === 'up' ? button : row.isButton ? rows.length - 1 : state.row, key === 'up' ? -1 : 1) };
  if (key === '\t') return { ...next, row: row.isButton ? nextRow(rows, -1, 1) : button };
  if (key === 'left' || key === 'right') {
    const by = key === 'left' ? -1 : 1;
    if (row.isButton) return { ...next, row: Math.min(rows.length - 1, Math.max(button, state.row + by)) };
    return row.press || row.isCheck || row.isRadio ? next : step(by);
  }
  if (key === ' ' && row.isCheck) return step(1);
  if (row.isRadio && !row.value && (key === ' ' || key === 'enter')) return changeTo(true);
  if (key === 'enter') {
    if (row.press) return row.press(next);
    if (row.typed) return { ...next, typing: true };
    // In the installer, Enter goes on to the button and never installs by itself.
    if (state.installer) return { ...next, row: button };
    return row.isRadio ? next : step(1);
  }
  if (key === 's' && !state.installer) return save(next);
  if (key === 'q') return quit(next);
  return state;
}

/** Take a value typed for the current row; an empty line keeps the old one. */
export function enterText(state, text) {
  const next = { ...state, typing: false }, row = settingsRows(state)[state.row], value = (text ?? '').trim();
  if (!value) return next;
  const error = row.typed(value);
  return error ? { ...next, message: error.replace(/^[^:]*: /, '') } : row.set(next, value);
}

// ---------- drawing ----------

/** Break text into lines of at most `width` characters, between words where possible. */
const wrap = (text, width) => (text.match(new RegExp(`.{1,${width}}(?:\\s+|$)|.{1,${width}}`, 'gu')) ?? []).map(line => line.trimEnd());

/** What the keys do on this row. */
function help({ installer }, row) {
  if (row.isRadio && !row.value) return `↑↓ move · Space or Enter choose · q ${installer ? 'cancel' : 'quit'}`;
  const enter = row.isButton ? 'press' : row.isRadio && !installer ? null : row.press ? 'open' : row.typed ? 'type a value' : installer ? 'continue' : 'next value';
  const change = row.isCheck ? 'Space tick' : row.isButton ? '←→ choose' : row.press || row.isRadio ? null : '←→ change';
  return ['↑↓ move', change, enter && `Enter ${enter}`, `q ${installer ? 'cancel' : 'quit'}`].filter(Boolean).join(' · ');
}

/** The screen as lines, the index of the line the current row is on, and how many lines at the end must stay visible. */
export function render(state, { color = true, columns = 80 } = {}) {
  const wrapped = (text, first = '  ') => wrap(text, Math.max(20, columns - 1 - first.length)).map((line, i) => `${i ? ' '.repeat(first.length) : first}${line}`);
  const style = code => text => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const bold = style(1), dim = style(2), heading = style('1;33'), highlight = style('30;46');
  const { installer } = state, all = settingsRows(state), current = all[state.row];
  const rows = all.filter(row => !row.isButton), buttons = all.filter(row => row.isButton);
  const widthOf = isCheck => Math.max(0, ...rows.filter(row => !row.isRadio && Boolean(row.isCheck) === isCheck).map(row => row.label.length)) + 3;
  const widths = { check: widthOf(true), value: widthOf(false) };
  const lines = [installer ? `${bold(`Cross-Agent Review ${installer.version}`)}  ${dim('One model is not enough.')}` : bold('Cross-Agent Review settings')];
  const about = () => [...laneNotes(state.config).flatMap(note => wrapped(note)).map(dim), ...reviewerWarnings(materializeConfig(state.config), state.agents).flatMap(text => wrapped(text, '  ! '))];
  let active = 0;
  rows.forEach((row, i) => {
    if (row.group !== rows[i - 1]?.group) {
      if (row.group === 'Everything else') lines.push(...about());
      lines.push('');
      if (row.group) lines.push(`${heading(row.group)}${GROUP_NOTES[row.group] ? `  ${dim(GROUP_NOTES[row.group])}` : ''}`);
    }
    const isActive = row === current, note = row.note ? `  ${dim(row.note)}` : '';
    if (isActive) active = lines.length;
    if (row.isCheck) {
      const box = row.isDisabled ? '   ' : `[${row.value ? 'x' : ' '}]`, text = `${box} ${row.label.padEnd(widths.check)}`;
      lines.push(row.isDisabled ? dim(`  ${text}  ${row.note}`) : `${isActive ? highlight(`› ${text}`) : `  ${text}`}${note}`);
      return;
    }
    if (row.isRadio) {
      const text = `(${row.value ? 'x' : ' '}) ${row.label}`;
      lines.push(`${isActive ? highlight(`› ${text} `) : `  ${text} `}${dim(`(${row.hint})`)}`);
      return;
    }
    const label = row.label.padEnd(widths.value), value = row.text(row.value);
    lines.push(`${isActive ? highlight(`› ${label}${row.options.length > 1 ? `‹ ${value} ›` : `  ${value}`}`) : `  ${label}  ${value}`}${note}`);
  });
  if (!state.isExpanded) lines.push(...about());
  const notes = (installer?.notes(state) ?? []).flatMap(note => wrapped(note));
  if (notes.length) lines.push('', ...notes);
  if (current.isButton) active = lines.length - 1;
  const message = state.message ? wrapped(state.message).map(style(33)) : [''];
  const line = buttons.map(row => (row === current ? highlight(`› ${row.label} `) : `[ ${row.label} ]`)).join('  ');
  lines.push(...message, `  ${line}`, dim(`  ${help(state, current)}`));
  return { lines, active, footer: message.length + 2 };
}

/** Cut a styled line to the terminal's width, so that one line stays one line when the screen is redrawn. */
function fit(line, columns) {
  let left = columns - 1;
  return line.replace(/(\x1b\[[\d;]+m)|([^\x1b])/gu, (_, code, char) => code ?? (left-- > 0 ? char : ''));
}

/**
 * Show the screen until the user saves or leaves. `save(state)` returns nothing, or throws to keep the screen open with
 * the reason. Returns null when the user left, and otherwise the state with what they asked for in `done`. Calling this
 * again with that state goes on in the same place, unless `drawn` is 0 because something was printed below it.
 */
export function runScreen(initial, save = () => {}, out = process.stdout) {
  let state = { ...initial, done: null }, drawn = initial.drawn ?? 0;
  const draw = () => {
    const { lines, active, footer } = render(state, { columns: out.columns || 80, color: !process.env.NO_COLOR });
    const room = Math.max(3, (out.rows || 40) - 1 - footer), full = lines.slice(0, -footer);
    // The empty line under the title goes first when the window is one line too small.
    const body = full.length > room ? full.filter((_, i) => i !== 1) : full, at = active - (full.length - body.length);
    const from = Math.max(0, Math.min(at - (room >> 1), body.length - room));
    const shown = [...body.slice(from, from + room), ...lines.slice(-footer)].map(line => `${fit(line, out.columns || 80)}\x1b[K\n`);
    out.write(`${drawn ? `\x1b[${drawn}A` : ''}\r${shown.join('')}\x1b[J`);
    drawn = shown.length;
  };
  return withRawMode((paused) => {
    for (;;) {
      draw();
      if (state.typing) {
        const { label, group } = settingsRows(state)[state.row], name = state.isExpanded ? `${group} ${label.toLowerCase()}` : label;
        state = enterText(state, paused(() => { out.write(`${name} (Enter keeps the current one): `); return readLine(); }));
        drawn += 1;
        continue;
      }
      state = update(state, readKey());
      if (state.done === 'quit') return null;
      if (!state.done) continue;
      if (state.done === 'expand') { draw(); return { ...state, drawn }; }
      try { save(state); return { ...state, drawn }; } catch (error) { state = { ...state, done: null, message: error.message }; }
    }
  });
}
