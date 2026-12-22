<!-- Target: about 30 content lines, roughly 500 words, excluding headings and blank lines.
     These are targets, not limits. Use one short sentence or bullet per line. -->

## What

<!-- Target: about 3 lines. One paragraph a non-engineer can read: what changed. -->

## Why

<!-- Target: one or two lines. Why this change exists. -->

## Decisions

<!-- Target: about 4 lines. Decisions this change makes, or "None". -->

## Refs

<!-- Target: about 1 line for each issue, in Linear (DIG-123) or in Linear local (DIG-L-123).
     Write `Closes DIG-123` when the merge completes the issue.
     Write `Refs DIG-123` when some of the work or a check stays after the merge.
     Write None when no issue covers the work.
     The agent that merges closes each `Closes` issue with the linear-issues skill.
     Keep this line when you refresh the PR body, also in a pipeline rerun. -->

None

## Evidence

<!-- Target: about 10 lines. Evidence, not assertion. The reviewer reads this.
     Put long output and evidence in a PR comment and link it here.
     Upload each screenshot to a PR comment, so that GitHub hosts it and no branch holds it.
     - Name this repo's verification commands and give short results; AGENTS.md names the commands.
     - Say what you exercised in the running application and what you saw.
       A passing suite alone is not evidence the behaviour is right.
     - Name the regression test and the CI job that runs it.
       State any skip condition, advisory-only coverage, or unverified scenario.
     - Not verified on the target: give the exact command an attended operator runs. -->

## Findings not fixed

<!-- Target: about 3 lines. Defects that you saw and left, because the fix takes the work away from the task.
     Fix the others in this PR. One line each:
     - <repo>:<path>:<line> | <defect> | DIG-<n> or DIG-L-<n>
     File an issue for each line before the merge, with the linear-issues skill. Another repo's finding names that repo.
     Delete this section when empty. -->

## Declarations

<!-- Target: about 2 lines. Only when they apply; delete the rest.
     - Touches schema, auth or secrets: say what any migration does and when it runs.
     - Deferred something: say what, and why deferring is safe.
     - Deletes a feature flag: say whether the feature goes live or is dropped. The title says the same.
     - Reaches live only after a manual step (a pin bump, an image rebuild, a clone pull, a deploy): name the step and who runs it. -->
