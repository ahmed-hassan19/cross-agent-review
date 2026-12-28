#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { initSync, parse, edit } from '@rainbowatcher/toml-edit-js';
import {
  HOST_LABELS, REVIEWER_LABELS, ROLES_NOTE as rolesNote, hostHomes, hostSkillDir,
  hookEntries, mergeHooks, removeHooks, opencodePlugin, chooseMode, chooseReviewers, defaultReviewers, hasOnlyNativeReviewers, reviewerReadiness, reviewerWarnings,
  LEGACY_NAME, hasLegacyHooks, isGeneratedPlugin, installedHosts, hostsWithProgram, hookedHosts,
} from '../skills/cross-agent-review/scripts/setup.mjs';
import { SKILL_DIR, debateHome, planLaneNames, repositoryScope, writeAtomic, skillVersion, runningReview, automationOff, onPath, opencodeHasSessionHooks, OPENCODE_SESSION_HOOKS_MIN } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { CONFIG_VERSION, REVIEWER_CLIS as reviewerCLIs, ROLE_LANES, rolesOf, globalConfigPath, activeConfigPath, legacyConfigPath, materializeConfig, parseConfigDocument } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { trustCodexHooks } from '../skills/cross-agent-review/scripts/lib/codex-hooks.mjs';
import { createPrompt, ignoringKeys } from '../skills/cross-agent-review/scripts/lib/prompt.mjs';
import { createState, expand, laneNotes, runScreen } from '../skills/cross-agent-review/scripts/lib/settings-screen.mjs';
import { screenChoices } from '../skills/cross-agent-review/scripts/settings.mjs';

const installCommand = 'npx --yes cross-agent-review';
/** `other` only needs the skill in ~/.agents/skills, which every installation writes. */
const labels = { ...HOST_LABELS, other: 'Another agent that reads ~/.agents/skills (reviews on request, no hooks)' };
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const stat = file => { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const installDir = () => path.join(os.homedir(), '.agents', 'skills', 'cross-agent-review');
const legacyInstallDir = () => path.join(os.homedir(), '.agents', 'skills', LEGACY_NAME);
function physicalPath(file) {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(physicalPath(path.dirname(file)), path.basename(file));
  }
}
const slot = file => path.join(physicalPath(path.dirname(file)), path.basename(file));

export function mergeCodex(text, home) {
  initSync();
  const doc = parse(text);
  for (const key of ['features', 'sandbox_workspace_write']) {
    if (doc[key] !== undefined && !object(doc[key])) throw new Error(`Codex ${key} must be a table`);
  }
  const roots = doc.sandbox_workspace_write?.writable_roots;
  if (roots !== undefined && (!Array.isArray(roots) || roots.some(root => typeof root !== 'string'))) {
    throw new Error('Codex writable_roots must be an array of paths');
  }
  if (doc.features?.hooks !== true) text = edit(text, 'features.hooks', true);
  try {
    if (roots === undefined) text = edit(text, 'sandbox_workspace_write.writable_roots', [home]);
    else if (!roots.includes(home)) text = edit(text, `sandbox_workspace_write.writable_roots.[${roots.length}]`, home);
  } catch {
    throw new Error('Cannot preserve this inline Codex writable_roots array. Convert sandbox_workspace_write to a [sandbox_workspace_write] table, then rerun. No settings changed.');
  }
  return text;
}

/** The counterpart: takes `home` out of the writable roots, with its comments and layout intact where that is possible. */
export function unmergeCodex(text, home) {
  initSync();
  const roots = parse(text).sandbox_workspace_write?.writable_roots;
  if (!Array.isArray(roots) || !roots.includes(home)) return text;
  const wanted = parse(text), quoted = JSON.stringify(home).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  wanted.sandbox_workspace_write.writable_roots = roots.filter(root => root !== home);
  const cut = text.replace(new RegExp(`\\s*${quoted}(?:\\s*,)?`), '');
  try { if (isDeepStrictEqual(parse(cut), wanted)) return cut; } catch { /* the path was somewhere else first */ }
  return edit(text, 'sandbox_workspace_write.writable_roots', wanted.sandbox_workspace_write.writable_roots);
}

function validateHooks(doc, file) {
  if (!object(doc) || (doc.hooks !== undefined && !object(doc.hooks))) throw new Error(`${file}: expected a settings object with a hooks object`);
  for (const groups of Object.values(doc.hooks || {})) {
    if (!Array.isArray(groups) || groups.some(g => !object(g) || (g.hooks !== undefined && (!Array.isArray(g.hooks) || g.hooks.some(h => !object(h)))))) {
      throw new Error(`${file}: invalid hook entries; fix them first`);
    }
  }
  if (doc.permissions !== undefined && (!object(doc.permissions) || (doc.permissions.allow !== undefined && !Array.isArray(doc.permissions.allow)))) {
    throw new Error(`${file}: invalid permissions`);
  }
}
/** A link to where we install, also when that folder is already gone. */
function isOurLink(file) {
  if (!stat(file)?.isSymbolicLink()) return false;
  const to = path.resolve(path.dirname(file), fs.readlinkSync(file));
  return [installDir(), legacyInstallDir()].some(dir => slot(dir) === slot(to));
}
function ownedSkill(file) {
  return isOurLink(file) || /^name: (?:cross-agent-review|cross-debate|debate)$/m.test(read(path.join(file, 'SKILL.md')))
    && fs.existsSync(path.join(file, 'scripts', 'debate.mjs'))
    && read(path.join(file, 'scripts', 'lib', 'common.mjs')).includes("'debate.run.v1'");
}

/**
 * What an installation from before 1.0 left on one host: the hook file that still runs the old folder, and the host's own
 * link or copy of the skill. A host that shares ~/.agents/skills has no entry of its own; that folder goes last, once.
 */
function legacyParts(host) {
  const { file } = hookEntries(host, path.join(installDir(), 'scripts', 'debate.mjs'));
  const entry = path.join(path.dirname(hostSkillDir(host)), LEGACY_NAME);
  const ownEntry = stat(entry) && slot(entry) !== slot(legacyInstallDir()) ? entry : null;
  return {
    hooks: hasLegacyHooks(host, read(file)) ? file : null,
    entry: ownEntry && ownedSkill(ownEntry) ? ownEntry : null,
    foreign: ownEntry && !ownedSkill(ownEntry) ? ownEntry : null,
  };
}
function refuseDuringReview() {
  const id = runningReview(debateHome());
  if (id) throw new Error(`Review ${id} is still running. Wait for it to finish, then try again.`);
}

function parseHooks(text, file) {
  try { return JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON (${error.message})`); }
}

/** Collects file changes in order, and refuses to touch a file that is not ours. */
function changeList() {
  const changes = [];
  const add = (file, kind, value) => {
    if (changes.some(change => slot(change.file) === slot(file))) return false;
    const previous = stat(file);
    const isOurs = () => (kind === 'remove' && previous.isFile() ? isGeneratedPlugin(read(file)) : ownedSkill(file));
    if (kind !== 'text' && previous && !isOurs()) throw new Error(`${file} already exists and is not a recognized cross-agent-review installation; move it aside first`);
    if (kind === 'text' && previous && !previous.isFile()) throw new Error(`${file} is not a regular file; resolve it first`);
    const before = kind === 'text' ? read(file) : null;
    if (kind === 'text' && before === value) return false;
    if (kind === 'link' && previous?.isSymbolicLink() && path.resolve(path.dirname(file), fs.readlinkSync(file)) === value) return false;
    changes.push({ file, kind, value, before, previous });
    return true;
  };
  return { changes, add };
}
const forHost = (host, run) => { try { run(); } catch (error) { throw Object.assign(new Error(`${plainLabel(host)}: ${error.message}`), { host }); } };

/** Claude Code may be told to run the skill by its link, its folder, or where that folder really is. */
const allowRules = catalog => [...new Set([catalog, installDir(), slot(installDir())])].map(dir => `Bash(node ${JSON.stringify(path.join(dir, 'scripts', 'debate.mjs'))}:*)`);

/** Take one agent's hooks, permissions and own skill entry away. `kept` are agents that may use the same skill folder. */
function removeHost(add, host, kept = []) {
  const catalog = hostSkillDir(host), { file } = hookEntries(host, path.join(catalog, 'scripts', 'debate.mjs')), before = read(file);
  const hasHooks = hookedHosts(path.join(installDir(), 'scripts', 'debate.mjs')).includes(host);
  if (host === 'opencode') { if (isGeneratedPlugin(before)) add(file, 'remove'); }
  else if (before.includes('debate.mjs')) {
    const doc = parseHooks(before, file);
    validateHooks(doc, file);
    // These also have the real path of a skill that was linked by hand.
    const allow = [catalog, path.join(path.dirname(catalog), LEGACY_NAME), installDir(), legacyInstallDir()].flatMap(dir => hookEntries(host, path.join(dir, 'scripts', 'debate.mjs')).allow ?? []);
    const without = removeHooks(host, doc, allow);
    if (!isDeepStrictEqual(without, doc)) add(file, 'text', json(without));
  }
  // Without our hooks, a writable root for the review history is not ours either.
  if (host === 'codex' && hasHooks) {
    const toml = path.join(hostHomes().codex, 'config.toml'), config = read(toml), without = unmergeCodex(config, debateHome());
    if (without !== config) add(toml, 'text', without);
  }
  const isShared = [installDir(), ...kept.map(hostSkillDir)].some(dir => slot(dir) === slot(catalog));
  if (!isShared && ownedSkill(catalog)) add(catalog, 'remove');
}

/** Everything that installing added. Settings, review history and backups stay. */
export function prepareUninstall() {
  refuseDuringReview();
  const { changes, add } = changeList();
  for (const host of Object.keys(HOST_LABELS)) forHost(host, () => {
    removeHost(add, host);
    const { entry } = legacyParts(host);
    if (entry) add(entry, 'remove');
  });
  // The hooks run from these folders, so they go last.
  for (const dir of [installDir(), legacyInstallDir()]) if (ownedSkill(dir)) add(dir, 'remove');
  return { changes, isUninstall: true };
}

/**
 * Build every file change before the single Apply prompt. No discovery command writes to agent homes. `removed` are the
 * agents that were set up and no longer should be.
 */
export function prepareInstall({ hosts, removed = [], config, configBefore, cwd = process.cwd() }) {
  if (!hosts.length || hosts.some(host => !Object.hasOwn(labels, host))) throw new Error('Choose a supported host');
  const parsed = parseConfigDocument(json(config));
  if (!parsed.ok) throw new Error(parsed.error);
  const target = installDir();
  const homes = hostHomes();
  const { changes, add } = changeList();
  let codexCommands = null;
  let codexHooksChanged = false;
  if (configBefore !== undefined && read(activeConfigPath()) !== configBefore) throw new Error('Reviewer settings changed while the installer was open; rerun to review them.');
  add(target, 'copy', SKILL_DIR);
  add(globalConfigPath(), 'text', json(parsed.document));
  const addHost = host => {
    const catalog = hostSkillDir(host);
    if (slot(catalog) !== slot(target)) add(catalog, 'link', target);
    const cli = path.join(catalog, 'scripts', 'debate.mjs');
    const entries = hookEntries(host, cli);
    if (entries.allow) entries.allow = allowRules(catalog);
    const before = read(entries.file);
    if (host === 'opencode') {
      if (before && !isGeneratedPlugin(before)) throw new Error(`${entries.file} is not a generated cross-agent-review plugin`);
      add(entries.file, 'text', opencodePlugin(cli));
    } else {
      const doc = before ? parseHooks(before, entries.file) : {};
      validateHooks(doc, entries.file);
      const changed = add(entries.file, 'text', json(mergeHooks(host, doc, entries)));
      if (host === 'codex' && changed) codexHooksChanged = true;
    }
    if (host === 'codex') {
      codexCommands = Object.values(entries.events).flat().map(entry => entry.command);
      const file = path.join(homes.codex, 'config.toml');
      add(file, 'text', mergeCodex(read(file), debateHome()));
    }
  };
  for (const host of hosts.filter(name => name !== 'other')) forHost(host, () => addHost(host));
  for (const host of removed) forHost(host, () => removeHost(add, host, hosts));
  // Everything from before 1.0 goes after the new files are in place, and the folder that old hooks run from goes last.
  const legacy = Object.keys(HOST_LABELS).map(host => ({ host, ...legacyParts(host) })), beforeLegacy = changes.length;
  for (const { host, hooks } of legacy.filter(part => part.hooks && !hosts.includes(part.host))) {
    if (host === 'opencode') add(hooks, 'remove');
    else add(hooks, 'text', json(mergeHooks(host, parseHooks(read(hooks), hooks), { events: {} })));
  }
  for (const { entry } of legacy) if (entry) add(entry, 'remove');
  const hasLegacyFolder = ownedSkill(legacyInstallDir());
  if (hasLegacyFolder) add(legacyInstallDir(), 'remove');
  const movesFromOldName = hasLegacyFolder || legacy.some(({ hooks, entry }) => hooks || entry);
  if (movesFromOldName) refuseDuringReview();
  return { changes, fromOldName: changes.slice(beforeLegacy), removed, cwd, target, configBefore, codexCommands, codexHooksChanged, movesFromOldName, leftAlone: legacy.flatMap(({ foreign }) => foreign ?? []),
    movedHosts: legacy.filter(({ hooks, entry }) => hooks || entry).map(({ host }) => host) };
}

/** A leftover copy does no harm, while failing here would report that a finished change did not happen, or hide why it did not. */
const discard = dir => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* see above */ } };
/** Move a folder, also to another volume. */
function moveDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  try { fs.renameSync(from, to); } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    discard(from);
  }
}

/**
 * Back up everything that is replaced or removed, a symlink as the link itself; restore it if applying fails. Sandboxed
 * agents can write to the state folder, so the backups only go there when nothing has to be restored from them any more.
 */
export function applyInstall(plan) {
  if (plan.configBefore !== undefined && read(activeConfigPath()) !== plan.configBefore) throw new Error('Reviewer settings changed while the installer was open; rerun to review them.');
  if (plan.movesFromOldName || plan.isUninstall) refuseDuringReview();
  const id = randomUUID(), backupRoot = path.join(debateHome(), 'install-backups', id);
  const privateRoot = path.join(os.homedir(), '.agents', `.cross-agent-review-${id}`);
  const applied = [];
  try {
    for (const change of plan.changes) {
      const { file, kind, value, previous, before } = change;
      const current = stat(file);
      if (current?.ino !== previous?.ino || current?.mtimeMs !== previous?.mtimeMs || (kind === 'text' && read(file) !== before)) {
        throw new Error(`${file} changed while the installer was open; rerun to review the new settings`);
      }
      const backup = previous ? path.join(privateRoot, String(applied.length)) : null;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (backup) {
        fs.mkdirSync(path.dirname(privateRoot), { recursive: true });
        fs.mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
        // Node 22 cannot copy a link whose target is gone.
        if (previous.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(file), backup, 'dir');
        else fs.cpSync(file, backup, { recursive: true, verbatimSymlinks: true });
      }
      applied.push({ file, backup, previous });
      if (kind === 'text') writeAtomic(file, value);
      else {
        fs.rmSync(file, { recursive: true, force: true });
        if (kind === 'copy') {
          fs.cpSync(value, file, { recursive: true, dereference: false });
          writeAtomic(path.join(file, 'VERSION'), `${version}\n`);
        } else if (kind === 'link') {
          fs.symlinkSync(value, file, 'dir');
        }
      }
    }
    const backedUp = applied.filter(({ backup }) => Boolean(backup));
    if (!backedUp.length) return null;
    writeAtomic(path.join(privateRoot, 'manifest.json'), json(backedUp.map(({ file, backup }) => ({ file, backup: path.join(backupRoot, path.basename(backup)) }))));
    moveDir(privateRoot, backupRoot);
    return backupRoot;
  } catch (error) {
    let isRestored = true;
    for (const { file, backup, previous } of applied.reverse()) {
      try {
        fs.rmSync(file, { recursive: true, force: true });
        if (previous?.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(backup), file, 'dir');
        else if (previous) fs.cpSync(backup, file, { recursive: true, verbatimSymlinks: true });
      } catch (restore) { isRestored = false; error.message += `\nRestore ${file} from ${backup}: ${restore.message}`; }
    }
    if (isRestored) discard(privateRoot);
    throw error;
  }
}

/** Codex writes trust outside applyInstall's backup window, so copy config.toml into the backup root first. */
export function backupCodexConfig(backupRoot) {
  const file = path.join(hostHomes().codex, 'config.toml');
  if (!stat(file)) return backupRoot;
  const root = backupRoot ?? path.join(debateHome(), 'install-backups', randomUUID());
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const backup = path.join(root, 'config.toml.pre-trust');
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const manifest = path.join(root, 'manifest.json');
  writeAtomic(manifest, json([...(stat(manifest) ? JSON.parse(read(manifest)) : []), { file, backup }]));
  return root;
}

const plainLabel = host => (host === 'other' ? 'another agent' : HOST_LABELS[host].replace(' (experimental)', ''));
const list = names => new Intl.ListFormat('en').format(names);
const compact = file => (file.startsWith(`${os.homedir()}/`) ? `~/${file.slice(os.homedir().length + 1)}` : file);
const reviewerName = lane => lane.provider ?? REVIEWER_LABELS[lane.implementer];
const describe = lane => [lane.implementer === 'native' ? `${lane.provider}, started by your agent` : reviewerName(lane), lane.model ?? 'its default model',
  ...(lane.effort || lane.variant ? [`${lane.effort || lane.variant} effort`] : [])].join(', ');

/** Agents to propose: those that already have our hooks, or on a first installation those whose program is here. */
function proposedHosts() {
  const hooked = hookedHosts(path.join(installDir(), 'scripts', 'debate.mjs'));
  const isUpdate = Boolean(hooked.length) || ownedSkill(installDir()) || ownedSkill(legacyInstallDir());
  // A CLI that is only used as a reviewer gets no hooks from an update.
  return { isUpdate, hooked, hosts: isUpdate ? hooked : hostsWithProgram() };
}

/** The agents as the screen lists them, with what each gets or why it is not ticked. */
function screenHosts(hooked) {
  const withProgram = hostsWithProgram(), found = installedHosts();
  return Object.entries(labels).map(([id, label]) => {
    if (id === 'other') return { id, label: 'Another agent', note: 'reviews when you ask', isAvailable: true };
    const isInstalled = hooked.includes(id), isAvailable = isInstalled || found.includes(id);
    const gets = !isAvailable ? 'not installed' : !withProgram.includes(id) ? 'settings found, but not the program' : isGitGateOnly(id) ? 'reviews when you ask, and Git checks' : 'automatic reviews';
    return { id, label, note: gets, isAvailable, isInstalled };
  });
}

/** What installing means for these agents and reviewers. */
function screenNotes({ before, isMove }) {
  return (state) => {
    const { mode, lanes } = materializeConfig(state.config);
    const names = [...rolesOf(mode).map(role => ROLE_LANES[role][0]), ...state.agents.flatMap(host => planLaneNames(host, { lanes, mode }))];
    const used = [...new Set(names.map(name => lanes[name]).filter(Boolean).map(reviewerName))];
    const isAutomatic = state.agents.some(host => host !== 'other' && !isGitGateOnly(host));
    return [
      ...(isMove ? [`This moves cross-debate to its new name. Your ${before.exists ? 'settings and review history are' : 'review history is'} kept.`, ...settingsFileNotes(before)] : []),
      ...(!state.agents.length || !used.length ? [] : isAutomatic
        ? [`Runs in every Git project, on your ${list(used)} quota.`]
        : [`Reviews run when you ask for one, and use your ${list(used)} quota.`]),
    ];
  };
}

/** Everything on one screen. Model lists take a moment, so the CLIs are only asked for them when somebody opens those rows. */
async function installOnScreen(ui, { available, current, before, configBefore, cwd, scope }) {
  const { isUpdate, hooked, hosts } = proposedHosts();
  const isMove = ownedSkill(legacyInstallDir()) || Object.keys(HOST_LABELS).some(host => legacyParts(host).hooks);
  let plan;
  let state = createState({
    config: current, clis: available, agents: hosts.length || !isUpdate ? hosts : ['other'],
    installer: { version, isUpdate, hosts: screenHosts(hooked), notes: screenNotes({ before, isMove }) },
  });
  for (;;) {
    state = runScreen(state, ({ agents, config }) => { plan = prepareInstall({ hosts: agents, removed: hooked.filter(host => !agents.includes(host)), config, configBefore, cwd }); });
    if (!state) throw new Error('cancelled');
    if (state.done === 'expand') state = expand(state, await ignoringKeys(() => screenChoices(available)));
    else if (state.done === 'details') {
      ui.note(details({ plan, scope }), 'Details');
      if (ui.isCancel(await ui.key({ message: 'Enter goes back · q cancel', keys: ['enter'] }))) throw new Error('cancelled');
      state = { ...state, drawn: 0 };
    } else {
      const { ok, checks, pullRequestGaps } = await ignoringKeys(() => reviewerReadiness(cwd, { globalConfig: state.config, seats: state.agents }));
      if (ok) return { hosts: state.agents, plan, notes: pullRequestNotes(pullRequestGaps) };
      state = { ...state, message: [...checks.filter(check => !check.ok).map(check => check.error), ...laneHints(checks, state.config, before.file)].join(' ') };
    }
  }
}

/** For a move that finds settings under both names. */
const settingsFileNotes = before => (before.exists && before.file === globalConfigPath() && stat(legacyConfigPath())
  ? [`Reviewers come from ${compact(before.file)}. The older ${compact(legacyConfigPath())} is not used.`] : []);
const pullRequestNotes = gaps => (gaps.length ? [`GitHub PR reviews will not run: ${gaps.join(', ')} has only native reviewers. Add a fallback with a CLI to use them.`] : []);
/** Reviewers named under `lanes` cannot be changed here. */
function laneHints(checks, config, file) {
  const lanes = checks.filter(check => !check.ok).map(check => check.lane).filter(lane => Object.hasOwn(config.lanes ?? {}, lane));
  return lanes.length ? [`To change ${list(lanes)}, edit "lanes" in ${compact(file)} and rerun.`] : [];
}

/** What is about to be installed, in a few lines. */
function summary({ hosts, config, readiness, plan, hostError, before }) {
  const { mode, lanes } = readiness;
  const names = mode === 'single' ? ['Reviewer'] : ['Lead', 'Challenger', 'Judge'];
  const seated = rolesOf(mode).map(role => lanes[ROLE_LANES[role][0]]);
  const isAutomatic = hosts.some(host => host !== 'other' && !isGitGateOnly(host));
  const used = [...seated, ...readiness.checks.map(check => check.entry)].filter(Boolean);
  const unavailable = readiness.checks.filter(check => !check.ok);
  const kept = before.keeps(config) ? 'reviewers, other settings' : before.exists ? 'other settings' : null;
  return [
    `Your agents   ${hosts.map(host => labels[host]).join(', ')}`,
    ...(plan?.removed.length ? [`To remove     ${plan.removed.map(host => labels[host]).join(', ')}`] : []),
    ...seated.map((lane, i) => `${names[i].padEnd(14)}${lane ? describe(lane) : 'not set'}`),
    ...laneNotes(config).map(note => `              ${note}`),
    '',
    ...(plan?.movesFromOldName ? [`This moves cross-debate to its new name. Your ${kept ? `${kept} and review history are` : 'review history is'} kept.`]
      : before.keeps(config) ? ['Your current reviewers and other settings are kept.'] : []),
    ...(plan?.movesFromOldName ? settingsFileNotes(before) : []),
    ...(isAutomatic
      ? [`Reviews will run in every Git project and use your ${list([...new Set(used.map(reviewerName))])} quota.`, `Stop them in one project with: ${installCommand} off`]
      : ['Reviews run when you ask for one.']),
    ...reviewerWarnings(readiness, hosts),
    ...pullRequestNotes(readiness.pullRequestGaps),
    ...(readiness.ok && !hostError ? [] : ['', 'This has to be fixed first:', ...(hostError ? [`  ${hostError}`, '  Or press c to leave that agent out.'] : []), ...unavailable.map(check => `  ${check.error}`),
      ...laneHints(unavailable, config, before.file).map(hint => `  ${hint}`)]),
  ].join('\n');
}
function details({ plan, scope }) {
  return [
    rolesNote, '',
    `This directory: ${scope.identity ? `${compact(scope.identity.worktreeRoot)} (${scope.warnings.length ? scope.warnings.join('; ') : scope.enabled ? 'reviews on' : 'turned off, and stays off'})` : 'not a Git project, so no automatic reviews here'}`,
    'Git projects where you have not turned reviews off get them.',
    '', 'Files to install or update:', ...plan.changes.map(change => `${compact(change.file)}${change.kind === 'remove' ? ` (remove${plan.fromOldName.includes(change) ? ', from cross-debate' : ''})` : ''}`),
    ...plan.leftAlone.map(file => `Left alone, because it is not a cross-debate installation: ${compact(file)}`),
    ...(plan.codexCommands ? ['Codex is told to trust the hooks added here, and only those.'] : []),
    'Existing settings are backed up. Whether the reviewer CLIs are signed in is not checked.',
  ].join('\n');
}
const isGitGateOnly = host => host === 'cursor' || (host === 'opencode' && opencodeHasSessionHooks() === false);

function closingNote({ hosts, plan, trusted, cwd, before, notes }) {
  const automatic = hosts.filter(host => host !== 'other' && !isGitGateOnly(host));
  const isOptedOut = repositoryScope(cwd).configured === false, isOff = automationOff(debateHome());
  const restart = [...new Set([...hosts, ...plan.movedHosts])].filter(host => plan.movedHosts.includes(host) || !plan.removed.includes(host));
  const alsoRestart = plan.removed.filter(host => !restart.includes(host));
  const commands = [
    [`${installCommand} check${hosts.includes('other') ? ' --agent other' : ''}`, 'check the installation'],
    [`${installCommand} settings`, 'change reviewers'],
    [`${installCommand} off`, 'no automatic reviews in this project'],
  ];
  const width = Math.max(...commands.map(([command]) => command.length)) + 3;
  return [
    `Installed for ${list(hosts.map(plainLabel))}.`,
    `Restart ${list(restart.map(plainLabel))} ${plan.movesFromOldName ? 'now: sessions left open have no reviews or push checks until then' : 'to load it'}.`,
    ...(plan.removed.length ? [`Removed from ${list(plan.removed.map(plainLabel))}.${alsoRestart.length ? ` Restart ${list(alsoRestart.map(plainLabel))} too.` : ''}`] : []),
    ...(before.file === legacyConfigPath() ? [`Your settings are now in ${compact(globalConfigPath())}. The old ${compact(legacyConfigPath())} is no longer used; you can delete it.`] : []),
    ...(hosts.includes('codex') ? [trusted ? 'Codex hooks trusted.' : 'In Codex, run /hooks and trust the cross-agent-review hooks.'] : []),
    '',
    ...(isOff ? [`Automatic reviews are paused everywhere, by DEBATE=off or ${compact(path.join(debateHome(), 'off'))}.`] : automatic.length ? ['Try it: enter plan mode in a Git project and describe a task. The review runs', `by itself in ${new Intl.ListFormat('en', { type: 'disjunction' }).format(automatic.map(plainLabel))}.`] : []),
    ...hosts.filter(isGitGateOnly).map(host => `${plainLabel(host)}: ask for each review; hooks gate Git only${host === 'opencode' ? `. Plan and code gates need OpenCode ${OPENCODE_SESSION_HOOKS_MIN} or later` : ''}.`),
    ...notes,
    ...(hosts.includes('other') ? ['In your other agent, ask for each review: cross-agent-review has no hooks there, so nothing runs or is blocked automatically.'] : []),
    ...(isOptedOut ? ['', `Reviews are off in this project. To turn them on: ${installCommand} on`] : []),
    '',
    ...commands.map(([command, what]) => `${command.padEnd(width)}${what}`),
  ].join('\n');
}

/** The same choices as questions, for a terminal that cannot show the screen. */
async function installWithQuestions(ui, { available, current, before, configBefore, cwd, scope }) {
  ui.intro(`Cross-Agent Review ${version}`);
  const chooseHosts = initialValues => ui.multiselect({
    message: 'Which agents do you work with?', required: true,
    options: Object.entries(labels).map(([value, label]) => ({ value, label })), initialValues,
  });
  let { hosts, hooked } = proposedHosts();
  if (!hosts.length) hosts = await chooseHosts([]);
  if (ui.isCancel(hosts)) throw new Error('cancelled');
  const mode = before.exists ? undefined : await chooseMode(ui, current);
  let config = await defaultReviewers(ui, { available, current, mode, agents: hosts });
  let plan;
  for (let key = null; key !== 'enter';) {
    const readiness = await reviewerReadiness(cwd, { globalConfig: config, seats: hosts });
    let hostError = null;
    plan = null;
    try { plan = prepareInstall({ hosts, removed: hooked.filter(host => !hosts.includes(host)), config, configBefore, cwd }); } catch (error) { if (!error.host) throw error; hostError = error.message; }
    ui.note(key === 'd' ? details({ plan, scope }) : summary({ hosts, config, readiness, plan, hostError, before }), key === 'd' ? 'Details' : '');
    const isReady = readiness.ok && Boolean(plan);
    const keys = [...(isReady ? ['enter'] : []), 'c', ...(plan ? ['d'] : [])];
    const enter = before.keeps(config) ? 'keep my current reviewers' : 'yes';
    key = await ui.key({ message: `${isReady ? `Install?  Enter ${enter} · ` : ''}c change · ${plan ? 'd details · ' : ''}q quit`, keys });
    if (ui.isCancel(key)) throw new Error('cancelled');
    if (key !== 'c') continue;
    // Leaving either step keeps what was there, and comes back to the question.
    const chosen = await chooseHosts(hosts);
    if (ui.isCancel(chosen)) continue;
    hosts = chosen;
    try { config = await chooseReviewers(ui, { available, current: config, agents: hosts }); }
    catch (error) { if (error.message !== 'cancelled') throw error; }
  }
  return { hosts, plan };
}

export async function install(ui = createPrompt(), cwd = process.cwd()) {
  try {
    if (!onPath('git')) throw new Error('Install Git, then rerun cross-agent-review.');
    const available = reviewerCLIs.filter(onPath);
    const configBefore = read(activeConfigPath());
    const checked = parseConfigDocument(configBefore || json({ version: CONFIG_VERSION }));
    if (!checked.ok) throw new Error(checked.error);
    const current = checked.document;
    const before = { file: activeConfigPath(), exists: Boolean(configBefore), keeps: config => Boolean(configBefore) && isDeepStrictEqual(config, current) };
    if (!available.length && !hasOnlyNativeReviewers(current)) throw new Error('Install and sign in to Claude Code, Codex, OpenCode, or Antigravity (agy) first, then rerun cross-agent-review.');
    const choose = ui.readsKeys ? installOnScreen : installWithQuestions;
    const { hosts, plan, notes = [] } = await choose(ui, { available, current, before, configBefore, cwd, scope: repositoryScope(cwd) });
    let backup = applyInstall(plan);
    let trusted = false;
    if (plan.codexCommands) {
      try {
        if (plan.codexHooksChanged) backup = backupCodexConfig(backup);
        ui.log.info('Trusting Codex hooks…');
        trusted = (await trustCodexHooks({ commands: plan.codexCommands }))?.ok === true;
      } catch (error) { ui.log.warn(`Could not trust Codex hooks: ${error.message}`); }
    }
    if (backup) ui.log.info(`Backups: ${compact(backup)}`);
    ui.note(closingNote({ hosts, plan, trusted, cwd, before, notes }), 'Next');
    return 0;
  } catch (error) {
    if (error.message === 'cancelled') { ui.cancel('Cancelled. No settings changed.'); return 0; }
    ui.cancel(error.message);
    return 1;
  }
}

/** Take it off this computer again, after showing which files change. */
export async function uninstall(ui = createPrompt()) {
  try {
    const plan = prepareUninstall(), hosts = hookedHosts(path.join(installDir(), 'scripts', 'debate.mjs'));
    if (!plan.changes.length) { ui.cancel('Cross-Agent Review is not installed.'); return 0; }
    ui.intro('Uninstall Cross-Agent Review');
    ui.note([
      ...plan.changes.map(({ file, kind }) => (kind === 'remove' ? `Delete  ${compact(file)}` : `Change  ${compact(file)} (only what was added for reviews)`)),
      '', `Your settings (${compact(activeConfigPath())}) and review history (${compact(debateHome())}) stay.`,
    ].join('\n'));
    if (await ui.confirm({ message: 'Uninstall?', initialValue: false }) !== true) { ui.cancel('Cancelled. Nothing was removed.'); return 0; }
    const backup = applyInstall(plan);
    ui.note([`Backups: ${compact(backup)}`, ...(hosts.length ? [`Restart ${list(hosts.map(plainLabel))}.`] : [])].join('\n'), 'Uninstalled');
    return 0;
  } catch (error) {
    ui.cancel(error.message);
    return 1;
  }
}

async function main(argv) {
  const help = argv.includes('--help') || argv.includes('-h');
  if (['--version', '-v'].includes(argv[0])) {
    console.log(`cross-agent-review ${version}`);
    if (fs.existsSync(path.join(installDir(), 'SKILL.md'))) console.log(`Installed skill: ${skillVersion(installDir())}`);
    else if (ownedSkill(legacyInstallDir())) console.log(`Installed skill: cross-debate ${skillVersion(legacyInstallDir())}; run ${installCommand} to upgrade`);
    return 0;
  }
  if (['--help', '-h'].includes(argv[0]) || (['install', 'uninstall'].includes(argv[0]) && help)) {
    console.log(`cross-agent-review

Install or update:
  ${installCommand}

Other commands:
  ${installCommand} <command>

  settings                    Change reviewers and options on one screen
  on                          Turn automatic reviews on in this Git project
  off                         Turn them off here and in linked worktrees
  scope status                Show whether they are on
  check                       Check the installation
  review <PR URL> --dry-run    Run models without posting the PR review
  uninstall                   Remove it; your settings and review history stay

Run installation in your own terminal. Node 22+ is required.`);
    return 0;
  }
  if (!argv.length || (argv.length === 1 && argv[0] === 'install')) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Installation needs an interactive terminal. Run ${installCommand} yourself.`);
    return install();
  }
  if (argv[0] === 'uninstall') {
    if (argv.length > 1) throw new Error('uninstall takes no arguments. To remove one agent, untick it in the installer.');
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Uninstalling needs an interactive terminal. Run ${installCommand} uninstall yourself.`);
    return uninstall();
  }
  let cli = path.join(installDir(), 'scripts', 'debate.mjs');
  if (!fs.existsSync(cli)) {
    const isOldCommand = ['plan', 'code', 'review', 'native', 'scope', 'stats', 'setup'].includes(argv[0]);
    const isCommand = isOldCommand || ['settings', 'on', 'off', 'check'].includes(argv[0]);
    const hasOldInstall = ownedSkill(legacyInstallDir());
    // Until the upgrade, the old installation still answers, so an opt-out it printed keeps working.
    if (help ? isCommand : isOldCommand && hasOldInstall) cli = path.join(help ? SKILL_DIR : legacyInstallDir(), 'scripts', 'debate.mjs');
    else throw new Error(hasOldInstall ? `Run ${installCommand} once to finish the move from cross-debate. Your settings are kept.` : `Install first: ${installCommand}`);
  }
  const result = spawnSync(process.execPath, [cli, ...argv], { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
