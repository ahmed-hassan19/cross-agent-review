import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CLI_REGISTRY, CONFIG_VERSION, MODES, OPTION_KEYS, ROLE_LANES, TOP_LEVEL_KEYS, modeOf, parseConfigDocument, rolesOf } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { SEATS } from '../skills/cross-agent-review/scripts/lib/common.mjs';

const page = fs.readFileSync('docs/configuration.md', 'utf8');
const scripts = 'skills/cross-agent-review/scripts';

test('the configuration page names every setting, so that someone can set it up from the page alone', () => {
  const code = fs.readdirSync(scripts, { recursive: true }).filter(file => file.endsWith('.mjs')).map(file => fs.readFileSync(path.join(scripts, file), 'utf8')).join('\n');
  // DEBATE_CHILD marks our own reviewers, and DEBATE_JSON is a placeholder in a prompt.
  const variables = new Set(code.match(/\bDEBATE(?:_[A-Z]+)+\b/g).filter(name => !['DEBATE_CHILD', 'DEBATE_JSON'].includes(name)));
  const fields = Object.values(CLI_REGISTRY).flatMap(cli => cli.supports);
  const settings = [...TOP_LEVEL_KEYS, ...OPTION_KEYS, ...fields, 'cli', 'fallbacks', ...Object.values(ROLE_LANES).flat(), 'plan-judge', ...variables, 'DEBATE=off', 'XDG_CONFIG_HOME', 'off', 'debate.enabled', 'debate.gitGate'];
  const isNamed = name => page.includes(`\`${name}\``) || page.includes(`"${name}"`);
  assert.deepEqual([...new Set(settings)].filter(name => !isNamed(name)), []);
  assert.deepEqual([...Object.keys(CLI_REGISTRY), ...MODES].filter(value => !page.includes(`"${value}"`)), [], 'and every value');
  assert.deepEqual(SEATS.filter(seat => !page.includes(`\`-${seat}\``)), [], 'and every agent');
});

test('every example on the configuration page and in examples/ is valid', () => {
  const blocks = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map(match => match[1]);
  assert.ok(blocks.length > 5);
  // The first and last are whole files. The others show one setting and leave out the version.
  const files = fs.readdirSync('examples').map(file => fs.readFileSync(path.join('examples', file), 'utf8'));
  for (const json of [blocks[0], blocks.at(-1), ...files]) {
    const { document, error } = parseConfigDocument(json);
    assert.equal(error, undefined, json);
    assert.deepEqual(rolesOf(modeOf(document)).filter(role => !document[role]), [], `a reviewer is missing in ${json}`);
  }
  for (const json of blocks.slice(1, -1)) {
    const snippet = JSON.parse(json);
    assert.ok(Object.keys(snippet ?? {}).length, json);
    assert.equal(parseConfigDocument(JSON.stringify({ version: CONFIG_VERSION, ...snippet })).error, undefined, json);
  }
});
