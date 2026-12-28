// settings.mjs — `debate.mjs settings`: change reviewers and options on one screen, or question by question where the
// terminal cannot show it. Only a person at a terminal can run it.
import fs from 'node:fs';
import path from 'node:path';
import { changeRepositoryScope, onPath, parseArgs, repositoryScope, resolveCwdArg, usage, writeAtomic } from './lib/common.mjs';
import { CONFIG_VERSION, REVIEWER_CLIS, activeConfigPath, globalConfigPath, readConfigFile, writeConfigAtomic } from './lib/config.mjs';
import { installedApps } from './lib/apps.mjs';
import { discoverModelCatalog } from './lib/model-catalog.mjs';
import { canReadKeys, createPrompt, ignoringKeys } from './lib/prompt.mjs';
import { configChanged, createState, laneNotes, projectChanged, runScreen } from './lib/settings-screen.mjs';
import { chooseReviewers, installedHosts, requireTty } from './setup.mjs';

const HELP = `debate.mjs settings — choose how many reviewers and which, backup, online checks and whether this project is reviewed

Usage:
  settings [--cwd <dir>]     needs an interactive terminal

Everything it changes is in ~/.config/cross-agent-review/config.json, except the project switch (on and off).
`;

const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
/** Which settings file is in use and what it says, to notice a change made while the screen is open. */
export function openSettings() {
  const file = activeConfigPath();
  try { return { file, text: readText(file), config: readConfigFile(file)?.document ?? { version: CONFIG_VERSION } }; } catch (error) { throw usage(`${error.message}. Fix that file first.`); }
}

/**
 * The project switch can be refused, for example during a review, and the disk can be full. So the new files are written
 * first, under other names, and only take their place once the project is switched.
 */
export function saveSettings(state, opened, cwd) {
  const isChanged = () => activeConfigPath() !== opened.file || readText(opened.file) !== opened.text;
  if (isChanged()) throw usage('The settings file changed while this screen was open. Quit and open it again.');
  const switchProject = () => { if (projectChanged(state)) changeRepositoryScope(cwd, state.reviewProject); };
  if (!configChanged(state)) { switchProject(); return; }
  const file = globalConfigPath(), before = readText(file);
  let isSwitched = false;
  const switchFirst = () => {
    switchProject();
    isSwitched = projectChanged(state);
    // The switch can wait for a lock, and somebody may have edited the file since.
    if (isChanged()) throw usage('the settings file changed meanwhile. Quit and open it again.');
  };
  try { writeConfigAtomic(file, state.config, before === null ? switchFirst : () => writeAtomic(`${file}.debate-bak`, before, switchFirst)); }
  catch (error) {
    throw isSwitched ? usage(`Reviews are ${state.reviewProject ? 'on' : 'off'} for this project now, but nothing else was saved: ${error.message}`) : error;
  }
}

/** What the rows for models and apps offer. */
export async function screenChoices(clis) {
  const catalogs = Object.fromEntries(await Promise.all(clis.map(async cli => [cli, await discoverModelCatalog(cli)])));
  return { catalogs, apps: installedApps().map(app => app.label) };
}

async function askQuestions(opened, cwd) {
  const ui = createPrompt();
  ui.intro('Cross-Agent Review settings');
  let config;
  try {
    config = await chooseReviewers(ui, { available: REVIEWER_CLIS.filter(onPath), current: opened.config });
    const isOnline = config.options?.webLookup !== false;
    const online = await ui.confirm({ message: 'Let reviewers check facts online?', initialValue: isOnline });
    if (ui.isCancel(online)) throw new Error('cancelled');
    if (online !== isOnline) config = { ...config, options: { ...config.options, webLookup: online } };
    saveSettings({ config, saved: opened.config, project: null }, opened, cwd);
  } catch (error) {
    if (error.message !== 'cancelled') throw error;
    ui.cancel('Cancelled. No settings changed.');
    return;
  }
  ui.outro(`Saved to ${globalConfigPath()}`);
  for (const note of laneNotes(config)) ui.note(note);
  ui.note('Edit that file for a backup reviewer. Use the on and off commands to choose which projects are reviewed.');
}

export async function main(argv) {
  const { flags } = parseArgs(argv, { values: ['cwd'] });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  requireTty('settings');
  const cwd = resolveCwdArg(flags.cwd ?? process.cwd()), opened = openSettings();
  if (!canReadKeys()) { await askQuestions(opened, cwd); return 0; }
  const { identity, enabled } = repositoryScope(cwd);
  const clis = REVIEWER_CLIS.filter(onPath);
  process.stdout.write('Asking your reviewer CLIs which models they have...\n');
  const state = createState({ config: opened.config, clis, ...await ignoringKeys(() => screenChoices(clis)), agents: installedHosts(), project: identity && { path: identity.worktreeRoot, enabled } });
  const saved = runScreen(state, current => saveSettings(current, opened, cwd));
  const showProject = on => process.stdout.write(`Reviews are ${on ? 'on' : 'off'} for ${path.resolve(identity.worktreeRoot)}\n`);
  // A save that failed halfway may still have switched the project.
  const isEnabled = identity && repositoryScope(cwd).enabled;
  if (!saved && identity && isEnabled !== enabled) showProject(isEnabled);
  else if (!saved) process.stdout.write('No settings changed.\n');
  else if (!configChanged(saved) && !projectChanged(saved)) process.stdout.write('Nothing to save.\n');
  else {
    if (configChanged(saved)) process.stdout.write(`Saved to ${globalConfigPath()}\n`);
    if (projectChanged(saved)) showProject(saved.reviewProject);
  }
  return 0;
}
