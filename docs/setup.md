# Setup and maintenance

Run the installer yourself in a terminal; start with [the README](../README.md#install). Your agent can write
[Cross-Agent Review's own settings file](configuration.md#for-agents) for you, but must not install hooks, run
`--write`, or edit the settings of Claude Code, Codex or another agent on your behalf.

See also [how a review runs](how-it-works.md), [T3 Code, Orca and other apps](apps.md) and [every setting](configuration.md).

## Change settings

```sh
npx --yes cross-agent-review settings
```

One screen shows [how many reviewers](configuration.md#one-reviewer-or-a-judge) check your work, their models and
effort, the backup used when a reviewer hits its usage limit, whether reviewers may check facts online, and whether the
current project is reviewed. Move with the up and down arrows. Space or Enter chooses the number of reviewers, left and
right change the other settings, and Enter on a model lets you type its name. To save, choose **Save** at the bottom (Tab
takes you there) or press `s`. In a terminal that cannot show the screen, the same command asks questions instead.

Settings the screen does not offer, such as separate reviewers per agent, stay as they are in the settings file; the screen
says where they apply.

To stop automatic reviews in one project, see [one project](configuration.md#one-project).

## Update, or add and remove agents

Rerun `npx --yes cross-agent-review`. It starts on **Keep my settings and update**, so Enter is enough. To add an
agent, tick it there first; to remove one, untick it. Updating turns automatic reviews on in every Git project that you
haven't turned off. Use `--version` to see both the installer and installed skill versions.

## Check the installation

```sh
npx --yes cross-agent-review check
```

It looks at the agents this computer has, or at one with `--agent codex`, without launching any reviewer. For Codex, it
reports whether Codex trusts each cross-agent-review hook and prints the required hook feature and writable root; it does not
parse TOML. After installing, restart your agent, verify CLI sign-in yourself, and run a small plan or code review to confirm
hooks fire.

`npx --yes cross-agent-review stats --since 30d` shows statistics of your reviews on this computer. Its `gates` section counts
how often an automatic check denied or blocked something, by plan or code, hook event and reason.

## Remove it

Finish or explicitly waive any active candidate first. Then run `npx --yes cross-agent-review uninstall`. It lists the files
first, and keeps your settings and review history.
[What it changes, and how to do it by hand](../skills/cross-agent-review/references/operations.md#removal).

## Upgrade from cross-debate

Cross-Agent Review was called `cross-debate` before 1.0. Run `npx --yes cross-agent-review` once in your own terminal, and
press Enter to keep your current reviewers. It copies all reviewer settings to
`~/.config/cross-agent-review/config.json`, replaces the hooks and removes the old skill folder.
Review history and project opt-outs stay as they are. Wait for running reviews to finish first, including pull request
reviews, which the installer cannot detect. Restart your agents afterwards: sessions left open have no reviews or push
checks until then.

If you run from a clone, pulling the rename breaks the link to the skill folder and stops the hooks. For each agent, link
the new folder and write the hooks again. For Claude Code:

```sh
rm ~/.claude/skills/cross-debate
ln -s ~/src/cross-debate/skills/cross-agent-review ~/.claude/skills/cross-agent-review
node ~/.claude/skills/cross-agent-review/scripts/debate.mjs setup hooks --agent claude --write
```

## Agents without their own setup

Any agent that reads skills from `~/.agents/skills` can run reviews when you ask for them. Choose "Another agent" in the
installer, which installs the skill without hooks. Nothing runs automatically and no commit or push is blocked there, so
ask for each review. You still need one of the four reviewer CLIs.

## Troubleshooting

| Check or symptom | Action |
|---|---|
| Missing reviewer or lane | Sign in to the intended CLI, put it on `PATH`, then rerun `npx --yes cross-agent-review` to configure reviewers. |
| Invalid `config.json` | Check `~/.config/cross-agent-review/config.json` against [configuration](configuration.md) and run `setup doctor`. |
| Hook definition found but no review | Check the Git project scope and restart the host. Definitions alone do not prove execution. |
| `codex hook trust` warns untrusted or modified | Codex skips hooks until trusted, and a changed command needs trusting again. Rerun the installer, or run `/hooks` in Codex and trust the cross-agent-review hooks. |
| Invalid JSON, TOML, or symlinked settings | Repair the settings file or resolve the symlink before rerunning; installation stops before Apply. |
| Inline Codex writable roots cannot be preserved | Convert the inline object to a `[sandbox_workspace_write]` table, keeping all existing roots. |
| Reviewer failed or was rate limited | Follow [failure recovery](../skills/cross-agent-review/references/operations.md#reviewer-failure-and-recovery); failure is not a passed review. |

Backups live under `$DEBATE_HOME/install-backups/`, defaulting to `~/.local/share/debate/install-backups/`.
Each backup has a manifest of original paths. Restore only the affected entries after checking for newer edits.

## Manual installation on Node 18+

The dependency-free skill runtime supports Node 18+ on macOS and Linux. This Claude Code example links a clone into
its skill catalog:

```sh
mkdir -p ~/src ~/.claude/skills
git clone https://github.com/ahmed-hassan19/cross-agent-review.git ~/src/cross-agent-review
ln -s ~/src/cross-agent-review/skills/cross-agent-review ~/.claude/skills/cross-agent-review
D="$HOME/.claude/skills/cross-agent-review/scripts/debate.mjs"
node "$D" setup
node "$D" setup doctor --agent claude --cwd "/absolute/path/to/project"
```

Install hooks only for hosts where you linked the skill. For Codex, use `.agents/skills` in place of
`.claude/skills`. The wizard prints required TOML changes; merge them into your Codex config, preserving
existing tables and roots. Replace the home-path placeholder or use your actual `DEBATE_HOME`:

```toml
[features]
hooks = true

[sandbox_workspace_write]
writable_roots = ["/absolute/path/to/your-home/.local/share/debate"]
```

Preview individual settings with `node "$D" setup reviewers` or `node "$D" setup hooks --agent claude`.
Add `--write` only in your own terminal. Claude Code's permission list matches literal paths, so `setup hooks --agent claude`
prints entries for both the linked and the real path of the skill. OpenCode lanes require `--opencode-model provider/model`. If a plugin
provides that model, [keep the plugin](configuration.md#opencode-plugins).

Restart your host; in Codex, run `/hooks` and trust the cross-agent-review hooks; then follow
[your first review](../README.md#try-it).
