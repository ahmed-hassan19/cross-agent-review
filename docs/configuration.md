# Configuration

Cross-Agent Review reads one file, `~/.config/cross-agent-review/config.json`. Set only what you need:

```json
{
  "version": "cross-agent-review.config.v1",
  "lead": { "cli": "codex" },
  "challenger": { "cli": "claude" }
}
```

That is a complete setup with two reviewers. Changes apply to the next review, without a restart. The examples below show one
setting each, so keep the `version` line in your file.

You don't have to write it by hand. `npx cross-agent-review settings` shows the common settings on one screen, or
[ask your agent](../README.md#choose-your-reviewers) to write the file for you.

## Reviewers

### Lead and Challenger

The Lead reviews your plans and code. The Challenger reviews your plans too, and on code it checks the Lead's findings and looks
for what the Lead missed. Give the Lead your strongest model, and the Challenger one from a different family.

```json
{
  "lead": { "cli": "codex" },
  "challenger": { "cli": "opencode", "model": "provider/model-id" }
}
```

`cli` is `"claude"`, `"codex"`, `"opencode"` or `"agy"` (Antigravity). Install it and sign in first.

### Model and effort

Leave them out to use the model and effort you chose in that CLI, for example with `/model`. Or set them for reviews only:

```json
{
  "lead": { "cli": "codex", "model": "gpt-6.3-astra", "effort": "high" },
  "challenger": { "cli": "claude", "model": "claude-opus-5-6", "effort": "xhigh" }
}
```

- **Claude Code** takes `low`, `medium`, `high`, `xhigh`, `max` or `ultracode` as `effort`.
- **Codex** and **Antigravity** take any effort the model supports. If an Antigravity name already ends in one, as in
  `gemini-4-carbon-high`, leave out `effort`.
- **OpenCode** always needs a `model`, written as `provider/model`. Instead of `effort` it takes a `variant` from your OpenCode
  settings.

`npx cross-agent-review check` shows the model and effort each reviewer will use.

### One reviewer, or a judge

Two reviewers are the default. `mode` changes that:

- `"single"`: only the Lead reviews, which uses the least quota. Choose a CLI you don't code with.
- `"pair"`: the Lead and the Challenger.
- `"judge"`: both, and a third model settles what they disagree on.

```json
{
  "mode": "judge",
  "lead": { "cli": "codex" },
  "challenger": { "cli": "claude" },
  "judge": { "cli": "opencode", "model": "provider/model-id" }
}
```

A file with a `judge` or a `review-final` lane uses the judge unless `mode` says otherwise. Reviewers that a mode doesn't use can
stay in the file for later. See [who decides](how-it-works.md#who-decides) for what each mode does with plans, commits and pull requests.

### Backup at a usage limit

When a reviewer reaches its usage limit, its backup takes over. The next round tries your first choice again. This backs up every
Codex reviewer:

```json
{
  "fallbackByCli": {
    "codex": [{ "cli": "claude", "model": "claude-fable-5-2" }]
  }
}
```

To back up a single reviewer, put `fallbacks` on it. You can list up to five, tried in order:

```json
{
  "lead": {
    "cli": "codex",
    "fallbacks": [{ "cli": "claude" }, { "cli": "opencode", "model": "provider/model-id" }]
  }
}
```

A timeout or a bad answer doesn't switch reviewers. [More about backups](how-it-works.md#backups-in-detail).

### Different reviewers for plans, code or one agent

`lanes` replaces the reviewer for one kind of review. Here Antigravity reviews the plans you make in Claude Code, and
everything else stays the same:

```json
{
  "lanes": {
    "plan-main-claude": { "cli": "agy", "model": "gemini-4-carbon", "effort": "high" }
  }
}
```

| Lane | Reviews | Normally |
|---|---|---|
| `plan-main` | plans | Challenger |
| `plan-debate` | plans, alongside `plan-main` | Lead |
| `review-main` | code | Lead |
| `review-debate` | the Lead's findings on code | Challenger |
| `review-final` | what the two disagree on in code | Judge |
| `plan-judge` | what they disagree on in a plan, when your agent asks | Judge |

Add `-claude`, `-codex`, `-opencode`, `-cursor`, `-agy` or `-other` to `plan-main` or `plan-debate` for plans made in that agent.
With one reviewer, only `review-main` and `plan-debate` are used.

`fallbackLanes` gives one lane its own backups:

```json
{
  "fallbackLanes": {
    "review-main": [{ "cli": "claude" }]
  }
}
```

## Options

All of these are `true` or `false`, and go under `options`:

```json
{
  "options": {
    "webLookup": false
  }
}
```

### `webLookup`

Reviewers may check facts online, such as a library's documentation. On by default.
[What each reviewer may do](../skills/cross-agent-review/references/operations.md#web-lookup).

### `nativeReviewers`

In T3 Code and Orca, your agent starts the reviewers itself, as threads or workers you can watch. Off by default, because they are
[less isolated](apps.md#reviewers-you-can-watch).

```json
{
  "options": { "nativeReviewers": true }
}
```

To have your agent start one reviewer in any app, whatever this option says, make it `native` and name the agent and model that
should answer. Give it a backup, because reviews of pull requests and of uncommitted changes can't use a native reviewer:

```json
{
  "challenger": {
    "cli": "native",
    "provider": "cursor",
    "model": "model-id",
    "fallbacks": [{ "cli": "claude" }]
  }
}
```

### `planSessionReuse`

A plan reviewer continues its own session in the next round instead of reading everything again, which saves tokens. On by default.

### `reviewContextIndex`

Code reviewers get a list of the functions you changed, with likely callers and related test files. It can miss some. On by default.

### `incrementalCodeReview`

From the second round on, reviewers of a small fix start from what changed since the last round. They can still read the whole
change. Larger fixes, and those that seem to change a shared interface, get a full review. Off by default.

## OpenCode plugins

With OpenCode 2, reviewers run without your plugins. If a plugin provides your model, keep it with its absolute path:

```json
{
  "opencodeKeepPlugins": ["/Users/you/.config/opencode/plugins/my-provider.js"]
}
```

With OpenCode 1, reviewers load all your plugins and instructions.
[More about isolation](../skills/cross-agent-review/references/operations.md#opencode-isolation).

## One project

Reviewers are the same in every project, so that a repository can't choose who reviews it. You can turn things off for one project;
run this inside it:

```sh
npx cross-agent-review off                      # no automatic reviews, commit or push checks
npx cross-agent-review scope git-gate disable   # only the commit and push checks off
```

`on` and `scope git-gate enable` undo them, and `scope status` shows what is on. Finish or explicitly waive any active
candidate before you turn reviews off. `off` covers the repository and its linked worktrees, but not separate clones. To run
these from elsewhere, add `--cwd "/path/to/project"`. Folders outside Git are never reviewed automatically.

The two switches are saved in the project's local Git settings, as `debate.enabled` and
`debate.gitGate`. A few unusual push commands [can still be blocked](how-it-works.md#commit-and-push-checks).

To turn everything off in all projects, create an empty file named `off` in `~/.local/share/debate`. Delete it to turn things back
on.

## Environment variables

Set these for one session, or in your shell profile. For a switch, use `1` or `0`.

| Variable | What it does |
|---|---|
| `DEBATE=off` | No automatic reviews, and no commit and push checks |
| `DEBATE_WEB_LOOKUP` | Overrides `webLookup` |
| `DEBATE_PLAN_SESSION_REUSE` | Overrides `planSessionReuse` |
| `DEBATE_REVIEW_CONTEXT_INDEX` | Overrides `reviewContextIndex` |
| `DEBATE_INCREMENTAL_CODE_REVIEW` | Overrides `incrementalCodeReview` |
| `DEBATE_HOME` | Where reviews of plans and commits are kept. Default: `~/.local/share/debate`. Reviews of pull requests and of uncommitted changes go to `~/.cache/debate-review` unless you pass `--out-dir` |
| `XDG_CONFIG_HOME` | The folder that holds `cross-agent-review/config.json`. Default: `~/.config` |
| `DEBATE_CODEX_ISOLATE` | `0` lets Codex reviewers load your own Codex instructions |
| `DEBATE_INLINE_INPUT_BYTES` | How much of a change goes straight into the reviewer's prompt. Default: `32768`, at most `262144` |
| `DEBATE_INLINE_OPENCODE` | `1` does the same for OpenCode reviewers, which can use more tokens |

## Complete example

```json
{
  "version": "cross-agent-review.config.v1",
  "mode": "judge",
  "lead": { "cli": "codex", "model": "gpt-6.3-astra", "effort": "high" },
  "challenger": { "cli": "claude", "model": "claude-opus-5-6", "effort": "high" },
  "judge": { "cli": "opencode", "model": "provider/model-id", "variant": "high" },
  "lanes": {
    "plan-main-claude": { "cli": "agy", "model": "gemini-4-carbon", "effort": "high" }
  },
  "fallbackByCli": {
    "codex": [{ "cli": "claude", "model": "claude-fable-5-2" }]
  },
  "options": {
    "webLookup": true
  }
}
```

There are smaller ones in [examples](../examples).

## For agents

If someone asked you to set this up:

1. Find the file: `cross-agent-review/config.json` in `$XDG_CONFIG_HOME`, or in `~/.config` when that isn't set. Keep every
   setting you weren't asked to change. If there is only a `cross-debate/config.json` in the same folder, from before 1.0, start
   from that and write the new file.
2. Check that each reviewer's CLI is installed, for example with `command -v codex`. A `native` reviewer has none.
3. Leave out `model` and `effort` unless you were given them. The names on this page are only examples. OpenCode and `native`
   reviewers can't do without a `model`, and `native` ones also need a `provider`, so ask for what is missing. Don't guess
   model names.
4. Show the complete file, and save it once the user agrees. A setting that isn't on this page is an error.
5. If you have the cross-agent-review skill, check the file with `node "<skill folder>/scripts/debate.mjs" setup doctor`, using the
   skill's absolute path, and fix what it says about the file. If you don't have the skill, ask the user to run
   `npx cross-agent-review` in their own terminal. It shows the reviewers from the file, and they choose
   **Install** there.

Don't run the installer or any other `npx cross-agent-review` command yourself: inside a project, `npx` can start a program of the
same name that belongs to the project. Don't edit the hooks or settings of Claude Code, Codex or another agent either.
