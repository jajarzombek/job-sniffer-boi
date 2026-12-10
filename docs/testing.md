# Testing

## Kinds of tests

| What                             | Where                    | Notes                                                                 |
| -------------------------------- | ------------------------ | --------------------------------------------------------------------- |
| Pure logic (filter, FX, parsers) | `test/<module>.test.ts`  | Parsers read recorded pages from `test/fixtures/`                     |
| Database                         | `test/db.test.ts`        | Temporary SQLite file per test                                        |
| Scan end to end                  | `test/scan.test.ts`      | Fixture `fetchText`, fake `runClaude`, temporary data directory       |
| Dashboard HTTP                   | `test/dashboard.test.ts` | Server on port 0 (random), real HTTP requests with `fetch`            |
| Prompts                          | `test/prompts.test.ts`   | Prompt contains the data block and the tool list; schema rejects junk |

All tests run with `node --test` and never touch the network or `claude -p`.

## Rules

- Test first: red, minimal code, refactor.
- A test describes behavior, not implementation.
- Every spec scenario has at least one test.
- Test data builders stay minimal; case-specific data lives in the test.
- No dependence on order or global state; inject the clock instead of using real time.
- No sleeps. Synchronize on explicit signals; every wait is bounded.
- When a test guards a fix (a constraint, an escape, an Origin check), prove it has teeth: remove the fix temporarily and see the test fail.
- Each test that writes data gets its own temporary directory (`fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"))`) and removes it afterwards. Never write to `data/` or `companies/`.
- Servers in tests listen on port 0 and read the assigned port back. Never bind a fixed port, not even a default.
- Fixtures are real responses, trimmed to what the test needs and stripped of anything personal. Name them after the source and the case: `ashby-n8n-two-offers.json`.
- The fake `runClaude` returns canned JSON per prompt kind and records the calls, so a test can assert the model, the tool list and that untrusted text sat in the data block.
