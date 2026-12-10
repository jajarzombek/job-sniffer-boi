# Roadmap

Each step is one OpenSpec change, one branch and one PR, delivered with `openspec-propose` and `/deliver`.

| #   | Change                                                                           | What works after the merge                                          | Claude calls     | Agent model |
| --- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------- | ----------- |
| 0   | `chore: bootstrap`                                                               | Tooling, CI, agent workflow (done)                                  | none             | -           |
| 1   | Ashby offers for a manual company list, SQLite, new and gone detection           | First live `npm run scan` (done)                                    | none             | default     |
| 2   | Greenhouse, Lever, Workable                                                      | Offers from all four ATS (done)                                     | none             | sonnet      |
| 3   | Hard filter and ECB rates                                                        | Only matching offers (done)                                         | none             | sonnet      |
| 4   | Discovery from WorkRemotely.eu, EuropeanRemote, Just Join IT; quick verification | The company list grows by itself; intermediaries are blocked (done) | Haiku            | default     |
| 5   | Scoring                                                                          | Offers ranked against `profile.md` (done)                           | Sonnet           | default     |
| 6   | Deep research, queue, dossiers                                                   | "Pros and cons for you" dossiers (done)                             | Opus             | default     |
| 7   | Read-only dashboard                                                              | Browsing in the browser (done)                                      | none             | sonnet      |
| 8   | Statuses, notes, "research now"                                                  | The full tool (done)                                                | Opus (on demand) | default     |
| 9   | `chore: scrub personal data`                                                     | No personal data or dead links in the tree (done)                   | none             | sonnet      |
| 10  | Configuration directory, country and currency                                    | `config/`, `config.example/`, any country (done)                    | recordings only  | default     |
| 11  | Configurable criteria, disqualifiers and dossier sections                        | Scoring and research fit any profile (done)                         | recordings only  | default     |
| 12  | `/radar-setup` interview and `npm run config:check`                              | A new user configures the tool by talking to Claude (done)          | none             | default     |
| 13  | `chore: public export`                                                           | Public repository without history, MIT licence                      | none             | -           |

Step 13, public export: the tracked files are copied without history into a new public repository, leaving out `openspec/changes/archive/`, under the MIT licence in `LICENSE`, with commits made by the GitHub login and its noreply address.

"Agent model" is the model `/deliver` passes to `implementer`, `review-consistency` and `review-quality` for that change; `default` keeps the model in each agent's frontmatter. `local-tester` and `pr-watcher` always keep theirs.
