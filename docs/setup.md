# Setup and maintenance

Run the installer yourself in a terminal; start with [the README](../README.md#install). Your agent can write
[Cross-Agent Review's own settings file](configuration.md#for-agents) for you, but must not install hooks, run
`--write`, or edit the settings of Claude Code, Codex or another agent on your behalf.

## Change settings, or turn reviews off for a project

```sh
npx --yes cross-agent-review settings
```

One screen shows [how many reviewers](configuration.md#one-reviewer-or-a-judge) check your work, their models and
effort, the backup used when a reviewer hits its usage limit, whether reviewers may check facts online, and whether the
current project is reviewed. Move with the up and down arrows. Space or Enter chooses the number of reviewers, left and
right change the other settings, and Enter on a model lets you type its name. To save, choose **Save** at the bottom (Tab
takes you there) or press `s`. Settings the screen does not offer, such as separate reviewers per agent, stay as they are
in `~/.config/cross-agent-review/config.json`; the screen says where they apply. In a terminal that cannot show it, the same
command asks questions instead.

Rerun `npx --yes cross-agent-review` to update. It starts on **Keep my settings and update**, so Enter is enough. To add an
agent, tick it there first; to remove one, untick it. Use `--version` to see both the installer and installed skill versions.

```sh
npx --yes cross-agent-review off            # no automatic reviews in this project
npx --yes cross-agent-review on             # and on again
npx --yes cross-agent-review scope status   # is it on?
npx --yes cross-agent-review check          # check the installation
```

Run these inside the project, or add `--cwd "/path/to/project"`. Git projects and separate clones receive automatic
reviews by default; `off` covers a repository and its linked worktrees. Updating activates existing Git projects unless explicitly
opted out. Non-Git directories stay off. `check` looks at the agents this computer
has, or at one with `--agent codex`, without launching any reviewer.
A single configured CLI works, though repeating the same CLI and model reduces diversity.
Restart the host, verify CLI sign-in yourself, and run a small plan or code review to confirm hooks fire.
For Codex, `check` reports whether Codex trusts each cross-agent-review hook and prints the required hook feature and
writable root; it does not parse TOML.

`npx --yes cross-agent-review stats --since 30d` shows statistics of your reviews on this computer. Its `gates` section counts
how often an automatic check denied or blocked something, by plan or code, hook event and reason.

Finish or explicitly waive any active candidate before turning reviews off. To remove everything, run
`npx --yes cross-agent-review uninstall`. It lists the files first, and keeps your settings and review history. [What it changes, and how to do it by hand](../skills/cross-agent-review/references/operations.md#removal).

## How a review runs

In Claude Code, Codex, OpenCode 2.2.1 or later and Antigravity's `agy` (experimental), a plan is reviewed before your agent
presents it, and local commits before your agent finishes. In Cursor (experimental), an older OpenCode or any other agent,
ask for it: `Use cross-agent-review to review this plan.`

Both reviewers read a plan at the same time, without seeing each other's findings. For code, the Challenger checks the
Lead's findings and looks for missed problems. Your agent verifies every claim either way and settles what the reviewers
disagree on, unless you chose a [judge](#who-decides) to rule on that first. If the
right fix depends on a product decision, it can ask you first. With one reviewer, that reviewer reads the plan or the code
and your agent rules on everything it finds.

A change that only touches docs or tests gets one reviewer in its first round. If your agent then only edits docs after a
review without blocking problems, there is no other round.

A plan's score is the lower of the two reviewers' scores, or the only reviewer's. Its review ends when:

- it scores 8 or more out of 10 with no blocking findings, and your agent's only edits address non-blocking feedback or
  clarify assumptions that were settled;
- your agent changed nothing; or
- three rounds are done, even if the score is below 8. Check the final report for open concerns.

Code reviews also end after three rounds at most, but have no score to reach. If a code review fails, the commit stays open
for review until a retry succeeds or you explicitly waive it.

### Who decides

What happens to the findings depends on the [mode](configuration.md#one-reviewer-or-a-judge):

| Mode | Plans | Local commits | GitHub pull requests |
|---|---|---|---|
| `single` | your agent rules on the Lead's findings | the same | your agent confirms findings before they are posted |
| `pair` | your agent rules on what both reviewers found | your agent settles what they disagree on | the Lead makes the final call |
| `judge` | the same, and your agent can ask the judge about a dispute | the judge settles what they disagree on | the judge makes the final call |

The judge should be a third model. If it is the same as the Lead or the Challenger, it rules on its own findings, and you get a
warning. On local commits it runs only when there is something to settle: the Challenger rejected a finding or added one, or the
two disagree on whether an earlier blocking problem is fixed. On pull requests it runs whenever there are findings.

A `plan-judge` lane gives plan disputes a judge of their own, also without one for code. If its CLI is missing, `check` warns you
and normal reviews still run.

### Backups in detail

- Backups are used only when a provider reports a usage limit, and every round starts with your first choice again.
- The most specific setting counts: `fallbacks` on a reviewer or `fallbackLanes` for its lane, then the shared lane of a lane for one
  agent, then `fallbackByCli`. An empty list `[]` means no backup. A backup can also be the name of a lane.
- A backup of the judge is skipped if it is the same model as one of the two reviewers, so that nobody judges their own findings. If
  no other backup is left, the review fails when the judge reaches its limit. This compares the models named in your file.
- A `native` judge can't run on a pull request, so a backup takes its place there. If every backup is the same as one of the
  reviewers, the first one judges anyway and the review warns you.
- A `plan-judge` has no backups.

If every backup fails too, see
[recovery](../skills/cross-agent-review/references/operations.md#reviewer-failure-and-recovery).

### Commit and push checks

Your agent needs your approval for the exact commit and destination before it pushes. To keep reviews but lift the commit
and push restrictions for ordinary Git commands in a project, run `npx --yes cross-agent-review scope git-gate disable`.
Your agent still needs your approval, and the hook can still block push commands it doesn't support. Restore the
restrictions with `scope git-gate enable`.

### Only the findings

To print a review of your working tree, or preview one of a GitHub pull request (with `gh` signed in):

```sh
npx --yes cross-agent-review review --local --base HEAD
npx --yes cross-agent-review review https://github.com/OWNER/REPO/pull/123 --dry-run
```

Both use your model quota, and your agent hasn't verified these findings. Without `--dry-run`, the second command posts one
comment review on GitHub.

With one reviewer and without `--dry-run`, findings aren't posted at first, because no second reviewer has checked them. The
command prints them, with another command that posts only the ones you or your agent confirm. A review without findings is
posted right away.

```sh
npx --yes cross-agent-review review https://github.com/OWNER/REPO/pull/123 --confirm REVIEW-ID:F1,F3
```

Use the ID it printed, and `none` in place of the findings if none of them hold up. A new push to the pull request needs a new
review.

For a pull request from someone you don't know, use `--dry-run` only. Reviewers can read files outside the project, and a pull
request can try to talk them into quoting one. A review that contains a key in a known format isn't posted, but the check
can't recognize every secret. Posting also runs the reviewers again, so a clean dry run doesn't vouch for the posted text.
`--confirm` is different: it runs nothing again and posts the findings as they were printed.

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

## Apps: T3 Code, Orca and others

T3 Code and Orca run the Claude Code, Codex and other CLIs you already have, with your own settings. Install cross-agent-review
once with the normal installer and its hooks work in both. If you add T3 Code later, rerun the installer so that its pull
request tool is covered as well. `setup doctor` lists the apps it finds and any gaps.

| | T3 Code | Orca (experimental) |
|---|---|---|
| Code review before your agent finishes | reminder; a review it began must be finished | same |
| Commit and push restrictions | yes | yes |
| Plan review | reminder in Claude threads; ask for it in Codex threads | yes, with `/plan` |
| The app's own pull request tool | blocked until you approve the push, in Claude and Codex threads | none found |

What is not covered:

- You can't turn on plan mode in T3 Code, and nothing else marks a message as the final plan. A missed plan review
  therefore can't be blocked, only reminded about. Threads that an agent starts in plan mode are checked as usual. T3 also
  doesn't tell Codex hooks which app they run in, so Codex threads get no plan reminder.
- T3 runs Antigravity with its own profile, which doesn't load the cross-agent-review hooks. Its pull request tool isn't checked
  in OpenCode threads either.
- If a remote pushes to a different address than it fetches from, T3's pull request tool stays blocked even after an
  approved push. Your agent can use `gh pr create` instead.
- A T3 Claude provider set up with a custom home directory doesn't read your `~/.claude` hooks.
- Orca keeps a separate Codex home for each extra Codex account, without the hooks. The default account uses `~/.codex` and
  is covered.
- Push and pull request buttons in an app's window are your own actions, so cross-agent-review doesn't restrict them.

Tried on macOS in December 2026 with Claude as the main agent, in T3 Code and Orca 1.4.319. Codex hasn't been tried in either
app yet.

Your agent can also start the reviewers inside the app, where you can watch them. Turn that on in the settings
screen, which shows the row when T3 Code or Orca is installed. We tried it with Claude and OpenCode reviewers: plan and code
reviews in T3 Code, a plan review in Orca. Read about the [weaker isolation](#reviewers-you-can-watch) first.

### Reviewers you can watch

Normally Cross-Agent Review runs reviewers in the background. With [`nativeReviewers`](configuration.md#nativereviewers) or a `native`
reviewer, your agent starts them instead: as threads in T3 Code, workers in Orca, or its own subagents. Cross-Agent Review still
writes the briefs, scans for secrets, checks the answers and issues the receipt. In other apps, ask your agent for a native review.

They are less strict than background reviewers:

- They load your own settings and instructions, and have the permissions your app gives them. In Orca that can be full access.
  Cross-Agent Review checks afterwards whether your checkout has changed files, a new commit or another branch, and discards the
  review if so, but can't prevent it. Your own edits and commits during the review count too.
- Your agent passes the answer on, so nothing proves which model wrote it. The receipt and the push request say so.
- Reviews of GitHub pull requests and of uncommitted changes never use them. Give a `native` reviewer a backup such as
  `"fallbacks": [{ "cli": "codex" }]` for those; `check` warns when one is missing.

If your agent can't start a reviewer, the review runs in the background when that CLI is installed.

### Adding another app

An app that only starts the CLIs needs nothing. If it has no plan mode, or gives agents a tool that pushes, add a row to
`APPS` in `skills/cross-agent-review/scripts/lib/apps.mjs`. The reminder, the push check, the hook entries and the doctor output
all come from that row.

Recheck the tool list when an app updates. In T3 Code's source on 2026-12-22, `pull_request_create` was the only agent tool
that pushes. `pull_request_merge` merges on GitHub, which cross-agent-review doesn't restrict in the shell either.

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
prints entries for both the linked and the real path of the skill. OpenCode lanes require `--opencode-model provider/model`. On OpenCode 2.x,
reviewers run isolated; if a plugin defines a lane's provider, add its absolute path to `opencodeKeepPlugins` in
`~/.config/cross-agent-review/config.json`.
Restart your host; in Codex, run `/hooks` and trust the cross-agent-review hooks; then follow
[your first review](../README.md#try-it).
