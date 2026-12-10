# AGENTS.md

job-sniffer-boi is a local radar for fully remote jobs open to the country you work from, with company research that supports a job decision. Simplicity and readability matter more than architecture. This file is the instruction set for every AI agent working in this repo.

## Language

Everything in this repository is written in English: code, comments, docs, specs, skills, agent definitions, commit messages, PR titles and descriptions, and the product's own output (dossiers, score reasons, CLI summaries, dashboard UI). The user chats with agents in their own language.

## Stack

Node 24 LTS running TypeScript by type stripping (no build step, `erasableSyntaxOnly`: no enums, namespaces or parameter properties), `node:sqlite`, `node:http`, `node:test`. `claude -p` (Claude Code headless) for judgment calls. No runtime dependencies; dev tools only.

## Environment

- Node comes from nvm. `.nvmrc` pins 24 and `npm run check` stops at once on another major version. If it does, run `source ~/.nvm/nvm.sh && nvm use` first.
- The OpenSpec CLI (`openspec`, 2.2.0) is installed globally, not in `package.json`: its dependency tree fails `npm audit`.
- No services, no ports to reserve. The dashboard and tests pick their own port.

## Commands

| What                      | Command                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| All checks (same as CI)   | `npm run check`                                                                  |
| Tests                     | `npm test` / `node --test test/<file>.test.ts`                                   |
| Style                     | `npm run fix`                                                                    |
| Type check                | `npm run typecheck`                                                              |
| Dead code                 | `npm run knip`                                                                   |
| Security                  | `npm run audit`                                                                  |
| Run on recorded data      | `npm run scan:fixtures`                                                          |
| Research on recorded data | `npm run research:fixtures` (after `scan:fixtures`, same `JOB_SNIFFER_DATA_DIR`) |
| Dashboard                 | `npm run dashboard`                                                              |
| Check the configuration   | `npm run config:check` (`JOB_SNIFFER_CONFIG_DIR=test/fixtures` for the fixtures) |
| Live scan and research    | `npm run scan`, `npm run research`: **user only**, blocked for agents            |

Parallel runs are safe: every test run uses its own temporary SQLite file and a random port. Never point a test at `data/`.

A task is done only when `npm run check` passes.

## Architecture

See `docs/architecture.md`.

- Data rules live in pure functions (`src/filter.ts`) and in SQLite constraints (`src/db.ts`).
- Entry points: `src/cli.ts` and `src/dashboard/server.ts`.
- One scan is orchestrated by `src/scan.ts`; each company's writes happen in one transaction.
- No background work: everything runs inside one CLI invocation.
- The network is reached only through `fetchText`, and `claude -p` only through `runClaude` in `src/claude.ts`. Both are passed in as parameters so tests can replace them.
- Out of scope: auth, multi-user, scheduling, notifications. Named in the README as known limitations.

## Testing

Test first, then code. Rules: `docs/testing.md`. Tests never touch the network or `claude -p`.

## Skills

OpenSpec skills live in `.agents/skills/` (symlinked from `.claude/skills/`). No third-party plugins are required.
Default flow for a change: `openspec-propose` -> `/deliver <change>`.

## Agents

Defined in `.claude/agents/`, orchestrated by `/deliver`.

| Agent              | Role                                               | Default model | Edits code |
| ------------------ | -------------------------------------------------- | ------------- | ---------- |
| implementer        | Implements spec tasks and fix lists, test-first    | opus          | yes        |
| review-consistency | Diff matches spec, conventions, test quality       | opus          | no         |
| review-quality     | Security, prompt injection, integrity, performance | opus          | no         |
| local-tester       | Exercises the CLI and dashboard on recorded data   | sonnet        | no         |
| pr-watcher         | CI, conflicts, comments; merge readiness           | sonnet        | no         |

The implementer and both reviewers run on opus on purpose: they decide what code lands, and here quality matters more than token cost. A change can override the model of `implementer` and both reviewers in the "Agent model" column of `docs/roadmap.md`; `/deliver` passes it on every Agent call.

Subagents cannot spawn subagents, so orchestration stays in the main session.

## Workflow

- A change is implemented only through `/deliver <change>`. Never implement its tasks inline, through the `openspec` router or its CLI fallback (`openspec instructions apply`): that skips the reviewers and the tester. The `openspec-apply-change` skill is removed from this project on purpose.
- The order of changes is in `docs/roadmap.md`.
- Behavior is described by specs in `openspec/specs/`. No feature without a change; the spec is the source of truth and `tasks.md` the list of steps.
- Work on a branch, never on `main`: `change/<change-name>` for spec changes, `chore/<slug>` for everything else. One change = one branch = one PR.
- Commits follow Conventional Commits and carry the user's git identity. No `Co-Authored-By` trailer.
- Out-of-scope ideas and unfixed review findings go to `docs/improvements.md` (IMP-NNN) in the same PR.
- Merge only after green CI and only on an explicit instruction from the user. Agents never merge.
- Never commit secrets or personal data: `config/` (with `profile.md`), a leftover root `profile.md`, `data/` (with the dossiers) and `.claude/settings.local.json` are ignored on purpose.

## Do not

- Disable ESLint, TypeScript or audit rules to get code through.
- Add runtime dependencies. Dev dependencies need a justification in the PR.
- Run a live scan or call `claude -p` directly; use `npm run scan:fixtures`.
- Over-engineer.
