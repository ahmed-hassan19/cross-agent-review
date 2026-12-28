# T3 Code, Orca and other apps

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

## Reviewers you can watch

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

## Other apps

An app that isn't listed here and only starts the CLIs needs nothing.
[Adding support for another app](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md#adding-another-app)
is for contributors.
