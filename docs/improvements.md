# Improvements backlog

Ideas deliberately outside the current scope. Each can become a spec change later (reference the ID). When it ships, set `Status: done` with the PR link.

## Entry format

```
## IMP-NNN: <short title>
- Status: open | done (<PR link>) | dropped (<reason>)
- Source: <change or review where it came up>
- Why: <problem or risk>
- Idea: <proposed solution>
- Touches: <capability>
- Size: S | M | L
```

## IMP-001: Eval set for the claude -p prompts

- Status: open
- Source: bootstrap grilling
- Why: prompts are business logic here, and no reviewer can tell whether a prompt change makes verification, scoring or research worse.
- Idea: a small set of recorded companies and offers (including one software house and one body-leasing intermediary) with the expected verdicts and score ranges; a script runs the prompts against it on demand and reports drift. Run by the user, never in CI.
- Touches: discovery, scoring, research
- Size: M

## IMP-002: Test the live fetch settings the CLI passes

- Status: open
- Source: ashby-offers review (consistency, nit)
- Why: the CLI passes `delayMs: 1000` and `timeoutMs: 30_000` to `createFetchText`, but no test checks these values, so the one-second floor between requests could drop unnoticed.
- Idea: move the values into named exported constants in `src/fetch.ts` and assert them in a test, or let `runCli` accept a fetchText factory that a test can inspect.
- Touches: offers
- Size: S

## IMP-003: Per-host request delay

- Status: open
- Source: ashby-offers implementation
- Why: `createFetchText` keeps one "last request ended" time for every host. Today only `api.ashbyhq.com` is called; once ECB rates are fetched, those requests will wait behind Ashby requests for no reason.
- Idea: keep the last end time per host (`new URL(url).host`) while still running requests one at a time.
- Touches: offers, compensation
- Size: S

## IMP-004: Name the watchlist when it is missing

- Status: open
- Source: ashby-offers local test
- Why: a live `scan` with no `watchlist.json` in the working directory exits 1 with a bare `ENOENT` message that does not say the watchlist is missing. The same holds for a missing `filter.json` in `loadFilterConfig`.
- Idea: in `loadWatchlist` and `loadFilterConfig`, catch `ENOENT` and throw `Watchlist <path> not found` and `Filter config <path> not found`, with a test for each.
- Touches: offers
- Size: S

## IMP-005: Report offers whose verdict flipped to pass

- Status: open
- Source: hard-filter design (open question)
- Why: after a change to `filter.json`, offers that were rejected before and pass now are stored with the new verdict but never listed, because they are neither new nor back.
- Idea: compare the stored verdict with the new one in `scanCompany` and list offers that went from `reject` to `pass` in the summary, for example under `Now passing:`.
- Touches: filtering, offers
- Size: S

## IMP-006: Store ECB rates and fall back to recent ones

- Status: open
- Source: hard-filter design
- Why: when the ECB request fails, every non-EUR salary is `unknown` and the scan exits with 2, although rates from the day before would be accurate enough for a yearly threshold.
- Idea: store the last successful rates (date and values) in the database and use them when the request fails, up to a maximum age; the summary still names the failure and the age of the rates used.
- Touches: filtering
- Size: S

## IMP-007: Show filter verdicts in the dashboard

- Status: done
- Source: readonly-dashboard design
- Why: the dashboard lists every open offer, including those the hard filter rejects, because reading the verdicts would make the first dashboard change depend on the filter's migration.
- Idea: show the verdict and reason from the hard-filter change on the list and the offer page, and hide rejected offers by default with a toggle to show them.
- Touches: dashboard, filtering
- Size: S

## IMP-008: Filter gone offers in SQL for the dashboard list

- Status: open
- Source: readonly-dashboard review
- Why: `listOffers` loads every offer, including gone ones, and the dashboard filters them in JavaScript. That is fine for a small list and wasteful when the table grows.
- Idea: push `gone_at IS NULL` into the SQL when the list grows, keeping the "show gone" toggle as a second query.
- Touches: db, dashboard
- Size: S

## IMP-009: Switch the database to WAL before dashboard writes

- Status: open
- Source: readonly-dashboard review
- Why: with the rollback journal the dashboard, now read-write, waits up to 5 s for a lock while a scan or research commits, and its reads and its writes (saving a status, "Research now") answer 500 `internal_error` when the lock is still held after that wait; a scan or research waits the same way behind a dashboard write.
- Idea: consider `PRAGMA journal_mode=WAL` in `openDb` and `openExistingDb`, so reads never wait for a writer, with a test that a dashboard read succeeds while a scan transaction is open.
- Touches: db
- Size: S

## IMP-010: Define stored verdicts and listings during an ECB rates outage

- Status: open
- Source: hard-filter review round 1
- Why: when the ECB request fails, non-EUR salaries become `unknown`. A stored salary `reject` is then overwritten by `pass`, and the offer is listed as new or back although nothing changed.
- Idea: the spec says what happens to stored verdicts and listings while rates are missing, for example keep the stored verdict for a salary that is `unknown` only because of the outage. Related to IMP-006.
- Touches: filtering, offers
- Size: S

## IMP-011: Decide how `gone` treats flipped verdicts

- Status: open
- Source: hard-filter review round 1
- Why: an offer that flipped from `reject` to `pass` and then left is reported gone though it was never reported new. An offer reported new that flipped to `reject` silently drops out of gone.
- Idea: the spec decides which verdict counts for `gone`, for example report gone only for offers that were last reported as new or back. Related to IMP-005.
- Touches: filtering, offers
- Size: S

## IMP-012: Close the compensation parsing gaps

- Status: open
- Source: hard-filter review round 1
- Why: `parseCompensation` has known gaps. A European thousands dot (`€ 120.000 – 150.000`) reads as 150. Any all-caps three-letter word is taken as a currency code. Only the first range of "Multiple Ranges" is read. The matcher regexes are also built again for every offer.
- Idea: read the dot as a thousands separator when three digits follow, accept only known ISO codes, read every range and take the highest upper bound, and precompile the matcher regexes once per scan.
- Touches: filtering
- Size: M

## IMP-013: Fetch Greenhouse pay per job for offers that pass every other rule

- Status: open
- Source: greenhouse-lever-workable design
- Why: the Greenhouse list request carries `pay_input_ranges`, but the entries are empty for many jobs (on the GitLab board about half the jobs have a range), and the documented place for pay is the single-job endpoint. Those offers pass the salary rule as `unknown`.
- Idea: after the hard filter, request `/v1/boards/<token>/jobs/<id>?pay_transparency=true` only for offers that pass every other rule and have no pay in the list, then re-run the salary rule on them. This keeps the request count to a handful per scan.
- Touches: ats, filtering, scan
- Size: M

## IMP-014: Read Lever boards on the EU instance

- Status: open
- Source: greenhouse-lever-workable design
- Why: Lever boards hosted in the EU answer on `api.eu.lever.co`, and `api.lever.co` answers 404 for them. Such a company fails on every scan with HTTP 404 and cannot be told apart from a mistyped slug.
- Idea: let a watchlist entry name the Lever region (or try the EU host after a 404) and add the EU host to the fixture host table.
- Touches: ats, watchlist, fetch
- Size: S

## IMP-015: Read Workable workplace type and salary through the careers POST API

- Status: open
- Source: greenhouse-lever-workable design
- Why: the Workable widget API gives only the `telecommuting` boolean and no pay, so a Workable offer has no `workplaceType` and `compensation` is always null (the salary rule passes it as `unknown`). The careers-page API (`apply.workable.com/api/v3/accounts/<subdomain>/jobs`) gives workplace type and sometimes salary, but it is a paginated POST and `fetchText` is GET-only.
- Idea: extend the `fetchText` seam (and the fixture reader) to a POST with a JSON body, page through the results, and map workplace type and salary to `Offer`. Check first that the endpoint is still public and keyless.
- Touches: ats, fetch
- Size: M

## IMP-016: Read Lever day and week intervals and `salaryDescription` text

- Status: open
- Source: greenhouse-lever-workable design
- Why: the Lever adapter gives `compensation` null for any interval other than year, month and hour, because `parseCompensation` would read a daily or weekly amount as yearly and reject the offer wrongly. The free-text `salaryDescription` is not read for the same reason. Those offers pass the salary rule as `unknown`.
- Idea: teach `parseCompensation` the periods `day` and `week` (converted with working-day and week counts the spec states), then map `per-day-wage` and `per-week-wage`; read `salaryDescription` only once the parser handles its wording.
- Touches: ats, filtering
- Size: M

## IMP-017: Read hybrid and on-site wording in Greenhouse and Workable location text

- Status: open
- Source: greenhouse-lever-workable design
- Why: Greenhouse and Workable give no workplace type. A location such as `Warsaw (Hybrid)` or `Berlin, on-site` has no remote word, so `isRemote` stays null and the remote rule passes the offer as `unknown`.
- Idea: when a location or office name contains `hybrid` or `on-site` as a whole word, map it to `workplaceType` `Hybrid` or `OnSite`, so the remote rule rejects it as it does for Ashby and Lever. Check the recorded boards for false positives first. Word matching stays a guess: the Greenhouse `isRemote` rule already skips negated and hybrid wording, but a phrase such as `Remote-first office in Berlin` still reads as remote.
- Touches: ats, filtering
- Size: S

## IMP-018: Greenhouse pay ranges are assumed annual

- Status: open
- Source: greenhouse-lever-workable review
- Why: Greenhouse gives no pay period, so the adapter writes every range as a yearly amount. Checked only on the GitLab board, where every range is titled "Salary Range" and is a yearly amount in USD. A board that publishes hourly or monthly ranges would have them read as yearly and could be rejected or passed wrongly by the salary rule.
- Idea: treat a range whose maximum is implausibly low for a year as unknown, or read the range title.
- Touches: ats, filtering
- Size: S

## IMP-019: An offer seen under a second company keeps the first company_id

- Status: open
- Source: greenhouse-lever-workable review
- Why: an `(ats, ats_id)` pair seen under a second company keeps the `company_id` of the first and is reported new on every scan of the second company.
- Idea: warn in the scan summary, or update `company_id` to the company that was read last.
- Touches: scan, db
- Size: S

## IMP-020: Count waiting offers precisely when profile.md is missing

- Status: open
- Source: scoring implementation
- Why: without a profile the input hash cannot be computed, so the summary counts only unscored offers as waiting. Scored offers whose text changed meanwhile are not counted, and every offer would be rescored if the profile came back different.
- Idea: store the offer-text hash and the profile hash separately, so the offer-text part can be compared without a profile.
- Touches: scoring
- Size: S

## IMP-021: Verify the live claude -p arguments

- Status: open
- Source: scoring implementation
- Why: `claudeArgs` passes `--tools ""` for an empty tool list, `--strict-mcp-config`, `--setting-sources ""` and reads `--output-format json`. Tests never spawn `claude`, so a flag that differs in the installed CLI version shows up only on the first live scan, as a scoring failure for every offer.
- Idea: after the first live scan, confirm the arguments against `claude --help` and adjust `claudeArgs` and its test.
- Touches: scoring

## IMP-022: Read scores for new and reappeared offers in one query

- Status: open
- Source: scoring review (review-quality, nit)
- Why: the scan calls `storedScore` once per new or reappeared offer when it builds the summary. Negligible at today's volume.
- Idea: read all scores for the scan's offer ids in one query.
- Touches: scoring
- Size: S

## IMP-030: Dot as thousands separator in salary text

- Status: open
- Source: salary-text-without-range review
- Why: `80.000 - 100.000 €` and `EUR 80.000` are read as 100 and 80 and would be rejected on salary. No current adapter emits this form (Ashby writes `€108.6K`, Greenhouse and Lever go through `String(number)`), so it only matters for a free-text source.
- Idea: treat a dot followed by exactly three digits and no K/M suffix as a thousands separator when the result is implausibly low for the period.
- Touches: filter
- Size: S

## IMP-031: Dashboard section for discovered companies

- Status: open
- Source: discovery design
- Why: companies to check manually are listed only once, in the scan summary where they got their outcome; there is no place to see them, or the other discovered companies, later.
- Idea: a dashboard "check manually" section listing `manual` companies with their careers link, and a view of all discovered companies with their status and reason.
- Touches: dashboard, discovery
- Size: M

## IMP-032: Re-verify manual and not-eligible companies

- Status: open
- Source: discovery design; configurable-country review
- Why: a company verified as `manual` or `not_eligible` is never checked again, although it may move to a supported ATS or start hiring in the configured country. Changing the `radar.json` country does not re-verify either: only `pending` rows are candidates (`discoveryCandidates` and `countUnverified` in `src/db.ts`), so `not_eligible`, `manual` and `watched` rows keep the verdict for the old country.
- Idea: verify `manual` and `not_eligible` companies again after some months, within the per-scan limit. Store `verified_country` on each verified row and treat rows verified for another country as pending.
- Touches: discovery, db
- Size: S

## IMP-033: Read more than the first page of an aggregator

- Status: open
- Source: discovery design
- Why: each source is read with one request, so only the newest jobs on WorkRemotely.eu and Just Join IT are seen.
- Idea: follow the source's paging up to a small fixed number of pages.
- Touches: discovery
- Size: M

## IMP-034: List and unblock blocked companies

- Status: open
- Source: discovery design
- Why: a company wrongly blocked as an intermediary can only be scanned through `watchlist.json`; the database trigger refuses any unblock.
- Idea: a CLI command that lists blocked companies with their reason and unblocks one through a deliberate path (for example a separate table of overrides the trigger consults).
- Touches: discovery
- Size: M

## IMP-035: Use the board check's offers in the same scan

- Status: open
- Source: discovery design
- Why: a newly watched company's board is read twice in its first scan: once by the board check and once by the company loop.
- Idea: pass the board check's offers to the company loop instead of reading the board again.
- Touches: discovery, scan
- Size: S

## IMP-036: Read EuropeanRemote less often

- Status: open
- Source: discovery design
- Why: the EuropeanRemote README changes about once a month, but every scan reads it.
- Idea: read it at most once a month, or with a conditional request (`If-None-Match`).
- Touches: discovery
- Size: S

## IMP-037: Give up on a company after repeated failed verifications

- Status: open
- Source: discovery design
- Why: a company whose verification always fails is tried on every scan, last in the queue but forever.
- Idea: after a fixed number of failed verifications, move it to `manual` with a reason naming the failures.
- Touches: discovery
- Size: S

## IMP-038: Move a watched discovered company to manual after repeated board 404s

- Status: open
- Source: discovery review
- Why: a watched discovered company whose board disappears (HTTP 404) fails on every scan, so the scan exits 2 forever, and there is no way to unwatch it.
- Idea: after a number of consecutive board 404s in the company loop, set the discovered company to `manual` with a reason naming the board (the trigger allows it; only `blocked` is final).
- Touches: discovery, scan
- Size: S

## IMP-040: Cap the cost of a research call

- Status: open
- Source: research design
- Why: a findings call with web tools can run many turns; the only bound today is the 600 s time limit and `--limit`.
- Idea: pass `claude -p` turn or budget flags to the research calls once they are verified on the live CLI.
- Touches: research
- Size: S

## IMP-041: Keep valid findings when the pros-and-cons call fails

- Status: open
- Source: research design
- Why: findings from a successful web research are discarded when the following pros-and-cons call fails, so the retry pays for the web research again.
- Idea: store the findings on the queue entry (or in `dossiers` with an empty pros and cons) and let the retry make only the pros-and-cons call.
- Touches: research
- Size: S

## IMP-042: Research the top queued companies inside scan

- Status: open
- Source: research design
- Why: the original product plan has research as part of the scan; today it needs a separate `npm run research`.
- Idea: an optional research step at the end of `scan` with its own small limit.
- Touches: research, offers
- Size: S

## IMP-043: Research companies without a supported ATS board

- Status: open
- Source: research design
- Why: companies found by discovery on another ATS have no board URL and are never researched.
- Idea: research them from their website instead of the board URL.
- Touches: research, discovery
- Size: M

## IMP-044: Show a dossier's age in the offer list

- Status: open
- Source: research design
- Why: the offer list does not show whether a company's dossier is fresh or close to the 183-day refresh.
- Idea: show the dossier's age and a "stale" mark next to the company in the list.
- Touches: dashboard
- Size: S

## IMP-045: Verify the 600 s findings time limit live

- Status: done (findings calls timed out at 600 s on a live run; limit raised to 1200 s and a 25-search budget added to the prompt)
- Source: research design
- Why: tests never run `claude -p` with web tools, so whether 600 s is enough for a findings call is unknown.
- Idea: check the duration on the first live `npm run research -- --limit 1` and adjust `FINDINGS_TIMEOUT_MS`. Also check that the findings call really used its web tools: `num_turns` in the CLI's JSON envelope must be above 1, otherwise the findings were written from memory and the `--tools`/`--allowedTools` arguments need another look.
- Touches: research
- Size: S

## IMP-046: Close the remaining Markdown escaping gaps in dossier files

- Status: open
- Source: research implementation
- Why: `renderDossier` escapes the characters that form links, HTML, code, emphasis, headings and tables, but a bare `https://` URL inside a claim can still be auto-linked by GFM extended autolinks, and a claim starting with `- ` or `1. ` can nest a list. Cosmetic: the dashboard renders from the stored JSON, not from the file.
- Idea: break autolinks (for example escape the `:` of `://`) and escape a leading list marker in each claim, pro and con.
- Touches: research
- Size: S

## IMP-050: Change an offer's status from the list

- Status: open
- Source: tracking design
- Why: changing a status takes a trip to the offer page.
- Idea: one small status form per row of the offer list.
- Touches: dashboard
- Size: S

## IMP-051: Notes on companies

- Status: open
- Source: tracking design
- Why: notes belong to offers, but some thoughts are about the company (for example an interview process that spans roles).
- Idea: a note per company, saved and shown on the company page.
- Touches: dashboard
- Size: S

## IMP-052: Status history with dates

- Status: open
- Source: tracking design
- Why: only the last save is kept, so the date the user applied is lost after a later change.
- Idea: store each status change with its date and show the history on the offer page.
- Touches: dashboard
- Size: M

## IMP-053: Let statuses feed other steps

- Status: open
- Source: tracking design
- Why: offers the user rejected still appear in the scan summary and still keep their company in the research queue.
- Idea: skip `rejected` offers in the scan summary and in `syncResearchQueue`.
- Touches: scan, research
- Size: M

## IMP-054: Cancel a research request

- Status: open
- Source: tracking design
- Why: a "Research now" pressed by mistake stays queued until `npm run research` handles it.
- Idea: a "Cancel request" form on the company page that turns a `requested` entry back into an `offer` entry or removes it.
- Touches: dashboard, research
- Size: S

## IMP-055: Export tracked offers as CSV

- Status: open
- Source: tracking design
- Why: the tracked offers cannot leave the dashboard, for example to a spreadsheet.
- Idea: a CSV export of status, note, company and posting URL.
- Touches: dashboard
- Size: S

## IMP-056: "Check manually" section for companies on unsupported ATS

- Status: open
- Source: tracking design
- Why: the original product plan asks for a section listing companies whose ATS job-sniffer-boi cannot read, to check by hand.
- Idea: after discovery, list those companies with their careers page in the dashboard.
- Touches: dashboard, discovery
- Size: S

## IMP-057: Migrate the database inside one write transaction

- Status: open
- Source: tracking review
- Why: `migrate` reads `user_version` outside a transaction, so when two processes (the dashboard and a scan) open the same old database at once, both see the old version and the second fails on `CREATE TABLE`.
- Idea: `BEGIN IMMEDIATE`, then read `user_version` and apply the pending migrations in that transaction.
- Touches: db
- Size: S

## IMP-058: One rule for when research can be requested

- Status: open
- Source: tracking review
- Why: the rule "research can be requested only when `boardUrl` is not null" is written in both `src/dashboard/html.ts` and `src/dashboard/server.ts`, so the form and the route can drift apart.
- Idea: a `canRequestResearch(company)` next to `boardUrl` in `src/dossier.ts`, used by both.
- Touches: dashboard, dossier
- Size: S

## IMP-059: Check that an offer exists without loading it

- Status: open
- Source: tracking review
- Why: the tracking route checks that the offer exists with `getOffer`, which reads the full row with its score and tracking joins.
- Idea: `SELECT 1 FROM offers WHERE id = ?` behind a small `offerExists` in `src/db.ts`.
- Touches: db, dashboard
- Size: S

## IMP-060: Bounded concurrency for claude -p calls in a scan

- Status: done
- Source: first live scan
- Why: verification and scoring call `claude -p` one at a time, so a scan with 20 verifications and many offers to score runs for a long time.
- Idea: run those calls with a small fixed concurrency (2 to 4), keeping each result written on its own and the progress lines in order of completion. Mind the Claude account's rate limits (a 429 or overload would turn into failures and exit 2) and that cost per call stays the same, only spent faster.
- Touches: discovery, score, scan
- Size: M

## IMP-061: Light palette for the dashboard

- Status: open
- Source: dashboard-polish design
- Why: the dashboard has one dark palette; a user who prefers light pages has no option.
- Idea: a light palette under `prefers-color-scheme: light`, or a manual switch (needs a cookie, since the dashboard runs no JavaScript), with the same contrast test as the dark palette.
- Touches: dashboard
- Size: S

## IMP-062: Pagination or a row limit for the offer list

- Status: open
- Source: dashboard-polish design
- Why: with `filtered=1` the list renders every stored offer in one long page, which can run to thousands of rows.
- Idea: a page size with next and previous links (query parameters, server-rendered), or a row limit with a note on how many rows were left out.
- Touches: dashboard
- Size: S

## IMP-063: Rejected offers counted per hard-filter rule

- Status: open
- Source: dashboard-polish design
- Why: the summary says how many offers the hard filter hides but not which rules hide them, so tuning `filter.json` takes a database query.
- Idea: count the hidden offers per rule in the summary (for example "120 location, 30 salary, …"), from the reasons the list already reads.
- Touches: dashboard, filtering
- Size: S

## IMP-064: Stop the dashboard in a finally block in the CLI tests

- Status: open
- Source: dashboard-polish implementation
- Why: two tests in `test/cli.test.ts` (the `PORT=0` startup test and "a migration-4 database is migrated…") start the dashboard server and stop it only at the end of the test body, so a failing assertion leaves the server running and `node --test` hangs instead of reporting the failure.
- Idea: wrap each test body after `startInProcess` in `try { … } finally { await run.stop(); }`, keeping the exit-code assertion on the normal path.
- Touches: dashboard
- Size: S

## IMP-065: Fold postings of one role whose title names the country

- Status: open
- Source: offer list folding
- Why: the list folds postings of one role only when the titles match after case and whitespace. Some companies put the country in the title ("Senior Engineer | Ireland | Remote", "Senior Engineer | Germany | Remote"), so those still show as one row per country.
- Idea: also fold titles that differ only in a segment that is a country or region name, or compare titles with the location words removed.
- Touches: dashboard
- Size: S

## IMP-066: Read more than the first page of WorkRemotely.eu

- Status: done (the source reads `/api/jobs`, every job in one response, and filters to the `radar.json` country the way the site does; NextLevelJobs.eu is still not a source)
- Source: first live discovery
- Why: discovery reads only `https://workremotely.eu/remote-jobs/poland` as served, which holds the first 30 of about 1,370 jobs; the rest load by JavaScript and `?page=` is ignored. A company listed on a later page was never discovered. NextLevelJobs.eu is not a source at all.
- Idea: find the request the page uses to load more jobs and read a bounded number of pages; consider NextLevelJobs.eu as a fourth source.
- Touches: discovery
- Size: M

## IMP-067: Restrict the radar country name to one short printable line

- Status: open
- Source: configurable-country review
- Why: `country.name` in `src/radar.ts` only has to be non-empty. It goes into prompt instruction text, and `src/cli.ts` prints it raw in the `Not hiring in <country>` discovery summary heading, the one summary line not passed through `printable()`.
- Idea: require one printable line of at most about 60 characters, for example `/^[\p{L}\p{M} .'-]{1,60}$/u`.
- Touches: configuration, discovery
- Size: S

## IMP-068: "Scored again" promise on offers that are never rescored

- Status: open
- Source: configurable-scoring implementation (task 3.2)
- Why: the offer page says "Scored with other criteria; it will be scored again at a later scan." for every stored score that lacks a configured criterion, but a scan rescores only open offers that pass the hard filter. A gone offer, or one the hard filter now rejects, keeps the text and is never scored again.
- Idea: on the offer page, say "it will be scored again at a later scan" only for an open, passing offer, and "Scored with other criteria." alone otherwise.
- Touches: dashboard
- Size: S

## IMP-069: Own-key check when parsing a score answer

- Status: open
- Source: configurable-scoring review (review-quality, round 2)
- Why: `scoreParser` in `src/prompts/score.ts` reads `ratings[criterion]` through the prototype chain. When Claude leaves out a configured `constructor` rating, the lookup returns `Object`; the answer is still rejected as missing only because every prototype member is a function, which `isObject` refuses.
- Idea: read the entry with `Object.hasOwn(ratings, criterion) ? ratings[criterion] : undefined`, as `weightedScore` and the dashboard do.
- Touches: scoring
- Size: S
