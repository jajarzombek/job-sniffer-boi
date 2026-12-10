---
description: Deliver a spec change end to end (implement, review, test, PR, watch)
argument-hint: <change-name>
allowed-tools: Bash, Read, Grep, Glob, Skill, Agent
---

Deliver the change `$ARGUMENTS`. You are the orchestrator: you coordinate subagents and run git and `gh` yourself; you do not write application code. Talk to the user in their language; everything you write to the repo or GitHub is in English.

## 0. Preconditions

- `openspec/changes/$ARGUMENTS/` exists with proposal, delta specs, design and tasks; otherwise stop and tell the user to run `openspec-propose`.
- `openspec validate $ARGUMENTS` passes.
- Node 24 is active (`source ~/.nvm/nvm.sh && nvm use`).
- You are on `change/$ARGUMENTS`, created from an up-to-date `main` (`git fetch origin` and compare with `origin/main` first).

## Models

Pass `model` explicitly on every Agent call. For `implementer`, `review-consistency` and `review-quality`, use the "Agent model" of this change's row in `docs/roadmap.md`; when it is `default` or the change has no row, use the model in the agent's frontmatter. `local-tester` and `pr-watcher` always use their frontmatter model.

## 1. Implement

Invoke `implementer` with the change name and the unchecked tasks, in small batches that each leave `npm run check` green. Commit after each batch with a Conventional Commit message, using the user's git identity and no `Co-Authored-By` trailer. Repeat until all tasks are ticked.

## 2. Review

Run `review-consistency` and `review-quality` in parallel, in one message, on the diff against `main`.
If any verdict is CHANGES REQUESTED, merge the findings into one fix list (drop duplicates, resolve contradictions with AGENTS.md and docs/architecture.md first) and pass it to `implementer`. Re-run only the reviewers that raised blockers or majors. Stop after 3 rounds and ask the user.

If a reviewer shows that the spec itself is wrong, not the code, stop and tell the user: the fix belongs in the change's specs (`openspec-update-change`), not in code that contradicts them.

### Backlog

Findings not fixed in this PR (minor, nit, out of scope) become IMP-NNN entries in `docs/improvements.md`, committed in this PR and listed in the PR body.

## 3. Test

Run `local-tester`. Bugs go back to `implementer` as a fix list, then re-run `local-tester`.

## 4. PR

1. Run `npm run check` yourself and confirm it passes.
2. Push the branch and open a PR with `gh pr create`. Title: a Conventional Commit. Body follows `.github/pull_request_template.md`: what changed, link to the change, how it was verified, review summary, backlog entries added.
3. Run `pr-watcher`. On NOT READY pass its fix list to `implementer`, commit, push, repeat. If checks are still running, wait for them with `gh pr checks <pr> --watch` once, then run `pr-watcher` again.

## 5. Finish

On READY TO MERGE, report to the user in their language with the PR link and a short summary: rounds of review, findings fixed, backlog entries added. Do not merge. After the user merges, suggest `openspec-archive-change`.

## Rules

- Never skip `npm run check` or disable lint, type or audit rules.
- Only `implementer` edits application code.
- Never run a live scan, `npm run research` or `claude -p`.
