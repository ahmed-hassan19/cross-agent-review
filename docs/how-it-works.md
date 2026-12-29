# How a review runs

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

## Who decides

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

## Backups in detail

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

## Commit and push checks

Your agent needs your approval for the exact commit and destination before it pushes. You can
[turn these checks off](configuration.md#one-project) for a project and keep the reviews. Your agent still needs your approval
then, and the hook can still block push commands it doesn't support.

Approvals record the exact push URL. Before requesting a push or branch deletion, move any HTTPS username or token
to a Git credential helper. Remove query strings and fragments too, since they can contain credentials.
SSH usernames such as `git@github.com` still work.

## Review without your agent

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
