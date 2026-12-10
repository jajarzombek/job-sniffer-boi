# job-sniffer-boi

Local radar for fully remote jobs open to the country you work from, with company research that supports a job decision.

It discovers companies on job aggregators, keeps only product companies (no software houses or body-leasing intermediaries), reads their offers straight from their ATS, filters and scores them against a personal profile, and researches each company that has a matching offer.

## Getting started

You need Node 24 through [nvm](https://github.com/nvm-sh/nvm) and [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in.

```bash
git clone <repository-url> job-sniffer-boi
cd job-sniffer-boi
nvm install
npm ci
```

Then create your configuration in `config/`, one of two ways (details in Configuration):

- run `/radar-setup` in Claude Code in this directory, which interviews you and writes the files, or
- copy the example and edit it: `cp -r config.example config`.

Check it, then run the first scan:

```bash
npm run config:check
npm run scan
```

The first scan calls `claude -p` on your Claude account, up to the `limit` values in `discovery.json` and `score.json` (see Cost below). `npm run dashboard` then shows the results at `http://127.0.0.1:4321/`, and `npm run research` writes dossiers for the companies with matching offers; start it with `npm run research -- --limit 1`.

To try the tool on recorded data, with no configuration of your own, no network and no `claude -p`:

```bash
export JOB_SNIFFER_DATA_DIR="$(mktemp -d)" JOB_SNIFFER_CONFIG_DIR=test/fixtures
npm run scan:fixtures
npm run dashboard
```

## Status

`scan` first finds new companies on three job aggregators and checks each one once (see Discovery), then reads the offers of the companies on the watchlist and of the discovered companies it watches from their Ashby, Greenhouse, Lever and Workable boards, applies the hard filter, scores the passing offers against `profile.md` with `claude -p` and reports what changed since the previous scan. `dashboard` shows the stored offers, sorted by score, in a page on your machine where you track each offer with a status and a note. `research` researches each company with a matching offer with `claude -p` and writes a dossier per company, ending with pros and cons for you. Features arrive as OpenSpec changes, in the order listed in `docs/roadmap.md`.

## Requirements

- Node 24 (`nvm use` reads `.nvmrc`)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) logged in, for `claude -p`
- The OpenSpec CLI for spec work: `npm i -g @fission-ai/openspec@2.2.0`
- A configuration directory (see Configuration); without `profile.md` in it nothing is scored

## Usage

```bash
npm ci
npm run scan            # live scan: discovery, then the watchlist and watched discovered companies
npm run scan:fixtures   # the same scan on recorded responses, no network
npm run research        # deep research of up to 5 queued companies (-- --limit N, 0 to 20; -- --new-only skips companies that have a dossier)
npm run research:fixtures  # the same research on recorded answers, no network, no claude -p
npm run dashboard       # the stored offers, with your statuses and notes, at http://127.0.0.1:4321/
npm run config:check    # validate every configuration file, no request, no database
```

### Configuration

Every configuration file lives in one directory: `config/` in the working directory, or the directory in `$JOB_SNIFFER_CONFIG_DIR` (a relative path counts from the working directory; an empty value counts as unset). `config/` is git-ignored. There are two ways to start:

- Run `/radar-setup` in Claude Code in this repository. It interviews you in your language, one topic at a time (country and currency, profile, roles, excluded technologies, levels, salary, criteria, disqualifiers, dossier sections, discovery sources, watchlist), shows the seven files and writes them to the configuration directory only after you agree. It never asks for your name, contact details or employer, and never runs a scan. It refuses a `JOB_SNIFFER_CONFIG_DIR` inside this repository other than `config/`, and Claude Code asks you to approve each file it writes outside `config/`.
- Or copy the example and edit the copy:

  ```bash
  cp -r config.example config
  ```

Either way, finish with `npm run config:check`. It loads every file with the rules `scan`, `research` and `dashboard` apply and prints the configuration directory, then `ok <file>` for each valid file and `<file>: <problem>` for the first problem in each other file (a missing or empty `profile.md` is a problem here). It exits with `0` when all seven files are valid and `1` otherwise, also when the directory is missing. It sends no request, opens no database and never calls `claude -p`. To check the fixture configuration, run `JOB_SNIFFER_CONFIG_DIR=test/fixtures npm run config:check`.

`config.example/` holds `radar.json`, `profile.md`, `filter.json`, `score.json`, `research.json`, `discovery.json` and `watchlist.json` with fictional values (a backend engineer working from Germany). Without the directory, `scan`, `research` and `dashboard` exit with `1` before any request, naming the directory, `config.example/` and `/radar-setup`; a missing file stops them the same way, naming the file. `scan:fixtures` and `research:fixtures` always read `test/fixtures/` and ignore `$JOB_SNIFFER_CONFIG_DIR`.

- `radar.json` holds the country you work from and the money: `country.code` (ISO 3166-1 alpha-2, two capital letters, such as `DE`), `country.name` (in English, such as `Germany`), `currency` (`EUR` or a currency on the ECB reference list, such as `SEK`) and `salary.minPerYear` and `salary.targetPerYear` (positive, the target not below the minimum). Every key is required and unknown keys are rejected; an invalid file stops `scan`, `research` and `dashboard` with exit code `1` before any request. The country goes into the quick verification, scoring and research prompts, the WorkRemotely.eu source and the scan summary. A changed country, currency or salary value rescores the passing offers at the next scan (within `limit`), and a changed country queues their companies for research again.
- `watchlist.json` lists the companies to scan, for example `{ "name": "GitLab", "ats": "greenhouse", "slug": "gitlab" }`. `ats` is `ashby`, `greenhouse`, `lever` or `workable`, and `slug` is the company's board name on that ATS: the name in `jobs.ashbyhq.com/<slug>`, the Greenhouse board token (the slug in `boards.greenhouse.io/<slug>` or `job-boards.greenhouse.io/<slug>`), the name in `jobs.lever.co/<slug>`, or the subdomain in `apply.workable.com/<slug>`. The same slug may appear under two ATS; an (ats, slug) pair may appear only once. Workable gives no pay, and Greenhouse gives pay only when the board list carries it.
- `filter.json` holds the hard filter: `location.accept` (the terms an offer location must contain, such as the country's English and local names and EU-wide terms like `EU`, `Europe` or `EMEA`; they are not derived from `radar.json`) and `location.unspecified`, `title.keywords`, `title.exclude` (technologies outside your stack; a title naming one as a whole word is rejected; may be empty), `level.accept` and `level.exclude`. The salary rule uses `salary.minPerYear` from `radar.json`, in its currency. Every key is required and unknown keys are rejected, `salary` included. Offers that fail a rule are stored with the reasons and left out of the summary; offers that miss the information pass. The remote rule is fixed. Thresholds apply at the next scan. `scan:fixtures` uses `test/fixtures/filter.json` instead.
- `discovery.json` holds the discovery settings: `sources`, the aggregators to read (any of `workremotely`, `europeanremote`, `justjoinit`, each at most once; an empty list turns reading off), and `limit`, the most quick verifications one scan makes (a whole number from 0). Both keys are required and unknown keys are rejected. An invalid or missing file stops the scan with exit code `1` before any request. `scan:fixtures` uses `test/fixtures/discovery.json`.
- `score.json` holds the scoring settings: `criteria`, `disqualifiers` and `limit`, the most `claude -p` calls one scan makes (a whole number from 0). Every key is required and unknown keys are rejected, `weights` and `salary` included; an invalid or missing file stops `scan`, `research` and `dashboard` with exit code `1`, naming the file, the entry and the problem. `scan:fixtures` uses `test/fixtures/score.json`.
  - `criteria` lists 1 to 12 criteria in the order Claude rates them, each `{ "key", "description", "weight" }`. A key is a lower-case letter followed by up to 39 lower-case letters, digits or underscores, unique in the list; a description is one line of at most 300 characters and tells Claude what to rate; weights are whole numbers from 0 summing to 100. `salary` is built in: write it as `{ "key": "salary", "weight": 25 }` without a description, and the prompt describes it and adds `salary.minPerYear` and `salary.targetPerYear` from `radar.json`, in its currency. Leave it out and the prompt has no salary criterion; the hard filter still applies the minimum. Two criteria of your own could be:

    ```json
    [
      { "key": "ml_path", "description": "path to ML/AI work for the candidate", "weight": 20 },
      { "key": "impact", "description": "impact (AI, climate)", "weight": 10 }
    ]
    ```

  - `disqualifiers` lists 0 to 10 disqualifiers of your own, each `{ "key", "description" }` with the same key and description rules. Three are built in and always asked for, before yours: `intermediary` (the employer is a recruiting agency or staffing intermediary), `not_eligible` (no employment or contract possible from the `radar.json` country) and `not_remote` (the role is not fully remote); a disqualifier of your own cannot take one of their names. `config.example/score.json` adds `travel` (travel above 20% of working time). A low rating never disqualifies an offer: to hide offers whose stack does not fit at all, write a disqualifier for it.
- `research.json` lists 0 to 6 extra dossier sections, each `{ "key", "heading", "description" }`: the key follows the criterion key rule and cannot be a fixed section, the heading is one line of at most 80 characters and the description, which tells Claude what to collect, one of at most 400. They come after the fixed sections, just before "Downsides", in file order. An invalid or missing file stops `scan`, `research` and `dashboard` with exit code `1`. `config.example/research.json` adds "On-call and incidents"; a section of your own could be `{ "key": "ai_ml_potential", "heading": "AI/ML potential", "description": "AI and ML work at the company and how a backend engineer could join it" }`. `research:fixtures` uses `test/fixtures/research.json`.
- `profile.md` describes the candidate in free text (git-ignored). Each offer that passes the hard filter is sent with it to `claude -p` (Sonnet, no tools), which rates each criterion in `score.json` from 1 to 5 with one sentence each and lists the built-in and your own disqualifiers that apply. An offer is scored again only when its title, locations, workplace or employment type, compensation or description, `profile.md`, the country, currency, salary minimum or target in `radar.json`, or the criteria or disqualifiers in `score.json` (keys, descriptions or order) changed. Weights and `limit` apply as they are, so changing only them never rescores: the weighted score is computed when it is shown. Without `profile.md` (or with an empty one) the scan still reads and filters offers, scores nothing and exits with `2`. `scan:fixtures` uses `test/fixtures/profile.md` and recorded answers in `test/fixtures/claude/`, and never calls `claude -p`.
- Cost: each scoring call is one Sonnet request on your Claude account. The first scan scores up to `limit` offers (newest first); the rest wait for later scans. Later scans call `claude -p` only for new or changed offers, except that a change to `profile.md`, the scoring values in `radar.json` or the criteria or disqualifiers in `score.json` rescores every open passing offer, up to `limit` per scan.
- The scan fetches the ECB euro reference rates first, to convert salaries to the `radar.json` currency (through EUR). Nothing is stored from them.
- A scan prints, per company, the number of open offers, how many pass the hard filter and how many passing offers are new, gone or back since the previous scan, then those offers, then every failure and why. A line `Rejected by the hard filter: N new or reappeared offers.` counts the offers that were left out (it is omitted when there are none). The line `Scoring: N scored, N waiting for the next scan, N failed.` counts the scoring calls; each offer that could not be scored, and a missing `profile.md`, are named under `Failed:`. New and reappeared offers show their weighted score (`score 79`), or none when the stored score was made with other criteria; offers with a disqualifier are left out and counted in `Disqualified by scoring: N new or reappeared offers.` A failed ECB request is listed first under `Failed:` as `ECB reference rates`. While it runs, the scan writes one progress line per step to stderr (`Verifying [Acme] (1/20)...`, `Reading ashby/acme (3/12)...`, `Scoring [Acme] Backend Engineer (2/30)...`); the summary on stdout is unchanged. Quick verification and scoring run up to four `claude -p` calls at once, so up to four progress lines can appear before the first answer; board reads and other requests stay one at a time.
- Exit codes: `0` every source, company and the ECB rates were read and every verification and scoring call succeeded, `2` at least one source, company, verification, the ECB request or a scoring call failed, or `profile.md` is missing (named in the summary; salaries in another currency than the `radar.json` one then count as unknown), `1` the scan could not run (missing configuration directory, missing or invalid `radar.json`, watchlist, `filter.json`, `score.json`, `research.json` or `discovery.json`, unwritable data directory, database that cannot be opened).
- After scoring, the scan puts each company with a matching offer (open, passing the hard filter, scored without a disqualifier) on the research queue when it has no dossier, its dossier is older than 183 days, or `profile.md`, the `radar.json` country or the extra sections in `research.json` changed since (their keys or descriptions; a change to only their headings makes only the pros-and-cons call). The line `Research queue: N companies waiting. Run npm run research to research them.` counts the queue; a scan never researches.
- Data goes to `$JOB_SNIFFER_DATA_DIR`, default `data/` (git-ignored). `scan:fixtures` uses `$JOB_SNIFFER_DATA_DIR` or else `data/fixtures/`, never the live database. Its fixture watchlist holds one company without a recording and four with a broken response (one per ATS) on purpose, and its recorded verification answers include one invalid answer, so it always exits with `2`.

## Discovery

Each scan starts by growing the list of companies by itself. It reads every source enabled in `discovery.json`, one request each: WorkRemotely.eu (jobs open to the `radar.json` country, see below), the EuropeanRemote list on GitHub and Just Join IT (remote offers on a Polish job board, so useful only when the country is Poland). Only company names and a link are taken from them, never offers. A name already on the watchlist is skipped, and names are matched without case, accents, punctuation or a legal suffix such as Inc or sp. z o.o.

- Each new company gets one quick verification with `claude -p` (Haiku, `WebSearch` and `WebFetch` only), once in its lifetime. Only its name, the sources and the link are sent, never `profile.md`. The answer says whether it is a product company or an intermediary (recruiting agency, staffing or body-leasing firm, or software house selling developer time), whether it hires people living in the `radar.json` country, and which ATS and board it uses.
- Outcomes: an intermediary is blocked for good; a company that does not hire in the country is marked not eligible and not scanned; a product company on Ashby, Greenhouse, Lever or Workable has its board read once and, if the board answers, is watched and scanned like a watchlist company from the same scan on; anything else (other ATS, unclear answer, board not found) is listed to check manually with its careers link.
- The summary prints `Discovery: N companies listed on N sources, N new, N verified, N waiting for the next scan, N failed.`, then the companies newly watched, to check manually, blocked as intermediaries and not hiring in the country (`Not hiring in Spain:` for country `Spain`). A source that cannot be read or yields no company, and a failed verification, are named under `Failed:` and make the scan exit with `2`. A failed verification is tried again on the next scan.
- WorkRemotely.eu: a job counts as open to the country when the site lists the country code among its eligible countries, or marks the job EU-wide, EMEA or worldwide. EU-wide and EMEA jobs therefore count for any configured country, also one outside Europe.
- Cost: each verification is one Haiku request with web search on your Claude account, at most `limit` per scan (200 in `config.example/discovery.json`); companies over the limit wait for later scans. A company is never verified twice once it has an outcome.
- A wrong block cannot be undone in the database. To scan a blocked company anyway, add it to `watchlist.json` with its ATS and slug: the watchlist always wins.
- `scan:fixtures` reads the recorded pages in `test/fixtures/sources/` and the recorded answers in `test/fixtures/claude/verify/`.

## Research

`npm run research` brings the research queue up to date, then researches queued companies one at a time, best matching offer first (companies whose research failed before go after those never tried). `--limit N` sets how many companies one run takes: a whole number from 0 to 20, default 5 (`npm run research -- --limit 1`). `--new-only` takes only companies without a dossier, so a prompt change that queues every researched company again does not hold up new ones. Companies left over wait for the next run.

- Each company gets two `claude -p` calls with Opus. The first gets only the company name, ATS and board URL, plus the `WebSearch` and `WebFetch` tools, and collects sourced claims in eight fixed sections (product and customers, projects, funding and revenue, layoffs, employee reviews, remote work culture, hiring from the `radar.json` country, headed "Hiring from <country name>", downsides) and the extra sections of `research.json`, just before downsides; it is told to use at most 25 web searches and may take up to 20 minutes. The second gets those findings and `profile.md`, with no tools, and lists the pros and cons for you. `profile.md` is never sent to the call with web access.
- The dossier is written to `companies/<ats>-<slug>.md` in the data directory (for example `data/companies/ashby-n8n.md`), replacing any previous one: the summary, the fixed and extra sections in prompt order with numbered source references, "Pros and cons for you" and the source list. Answers that fail their schema (for example a claim without an https source) are not stored.
- A company is researched again only when its findings are older than 183 days, the prompts, the `radar.json` country or the keys or descriptions of the extra sections in `research.json` changed (both calls), or when `profile.md` or only the headings of the extra sections changed (the pros-and-cons call only, reusing the findings).
- Cost: up to two Opus calls with web research per company, so the default run is at most 10 Opus calls on your Claude account. Nothing is called when the queue is empty or `--limit 0` is given. Start with `--limit 1`.
- The summary prints `Research: N researched, N pros and cons updated, N waiting, N failed.`, then each dossier path under `Dossiers:` and each failed company with the reason under `Failed:`. A failed company keeps its previous dossier and stays queued.
- Exit codes: `0` every attempted company succeeded (or none was attempted), `2` at least one failed, `1` the run could not start (unknown option, invalid `--limit`, missing configuration directory, missing or invalid `radar.json`, `score.json` or `research.json`, missing or empty `profile.md`, database that cannot be opened) or a dossier file could not be written.
- `research:fixtures` uses `test/fixtures/radar.json`, `test/fixtures/score.json`, `test/fixtures/research.json`, `test/fixtures/profile.md` and the recorded answers in `test/fixtures/claude/research/` and `proscons/`, and the data directory of `scan:fixtures`. Its recordings hold one complete research and one invalid findings answer on purpose, so it exits with `2`.

To try the fixture scan and research without touching `data/`:

```bash
export JOB_SNIFFER_DATA_DIR="$(mktemp -d)"
npm run scan:fixtures
npm run research:fixtures
```

## Dashboard

`npm run dashboard` serves the offers in `$JOB_SNIFFER_DATA_DIR` (default `data/`) at `http://127.0.0.1:4321/` and prints the address, the database file and how to stop it. It opens `jobs.db`, brings an older database up to date and never creates it: run a scan first, otherwise it exits with `1` and names the file. Reading pages changes nothing; saving a status or pressing "Research now" writes to `jobs.db`. It reads `radar.json`, `score.json` (for the criteria and weights) and `research.json` (for the extra sections) from the configuration directory and exits with `1` when the directory or one of the files is missing or invalid. To run it on the data of `scan:fixtures` without a `config/`, set `JOB_SNIFFER_CONFIG_DIR=test/fixtures`.

- The list shows the weighted score (the ratings times the current weights, divided by 5: 20 to 100), highest first. It shows a dash, and sorts the offer with the unscored ones, when the offer is unscored or its stored score lacks a criterion now in `score.json`; the next scan scores it again. Offers with a disqualifier are hidden, and only those; tick "disqualified" under "Show" (`?disqualified=1`) to list them, marked with their disqualifiers. The offer page shows each stored criterion with its rating, its current weight (a dash for a criterion no longer in `score.json`) and reason, and each disqualifier with its reason; for a score made with other criteria it says so instead of a weighted score.
- Offers the hard filter rejected are hidden by default, and the summary line says how many it hides. Tick "filtered out" under "Show" (`?filtered=1`) to list them, each marked with the rules that rejected it (`filtered out: location, salary`). A passing offer whose data the filter could not check is marked `unknown: <rules>`. The offer page has a "Hard filter" section with the verdict and each reason's rule, outcome and detail.
- The list keeps the title wide: it shows the first two locations with "+N more" (the full list is in the tooltip and on the offer page) and names the posting link after its ATS (`Ashby`, `Greenhouse`, `Lever`, `Workable`). In a narrow window each offer becomes a stacked card.
- The dashboard has one dark theme, with text, links, badges and focus outlines at WCAG AA contrast. It uses no JavaScript.
- The offer page links to its company page (`/companies/<id>`) and says in one line whether the company is researched (with the date), queued or not researched. The company page lists the company's open offers that pass the hard filter and its research status: for a researched company the dates, model and dossier file name, then the dossier itself (summary, website, the fixed and extra sections with numbered sources, and "Pros and cons for you"; an extra section added since the research reads "Not researched yet." and a stored section no longer in `research.json` is not shown); for a queued one the date it was queued, the failed attempts and the last failure reason. The dossier is shown from the database, so an edit to the Markdown file under `companies/` does not appear here. Only `https` sources become links. A database from before `research` shows every company as not researched and is not changed.

- Each offer has a status (`new`, `interesting`, `applied` or `rejected`) and a note of up to 4000 characters, saved from the form on the offer page with the date of the save. An offer you never saved is `new`. Scans, the hard filter, scoring and research never change them, also when an offer goes and comes back. The list shows each offer's status and hides `rejected` offers; the status filter (`?status=<status>`) shows only that status and combines with the other filters.
- "Research now" on a company page moves the company ahead of every company not requested in the research queue, after companies requested earlier; nothing runs in the dashboard. Run `npm run research` afterwards to research it. The page then says research was requested, and on which date, until the research is done.

- `PORT` sets the port (digits, 0 to 65535, default 4321). `PORT=0` lets the system choose a free one; read it from the `Dashboard:` line. If the port is taken it exits with `1` ("Port <port> is in use.").
- Stop it with Ctrl+C (or `SIGTERM`); it exits with `0`.
- To look at fixture data without touching `data/`:

  ```bash
  export JOB_SNIFFER_DATA_DIR="$(mktemp -d)" JOB_SNIFFER_CONFIG_DIR=test/fixtures
  npm run scan:fixtures
  PORT=0 npm run dashboard
  ```

- Local only: it listens on `127.0.0.1` and refuses any `Host` other than `127.0.0.1:<port>` or `localhost:<port>`, so a LAN name or a tunnel gets `403`. Saving takes a `POST` from the dashboard's own page: other web pages cannot save for you (the `Origin` and a per-start form token are checked). After a restart of the dashboard, reload an open page before saving.

`npm run check` runs every check CI runs.

## Known limitations

- Single user on localhost: no authentication.
- No scheduling or notifications: scans run when you start them.
- Only Ashby, Greenhouse, Lever and Workable are read; companies on other ATS are flagged for a manual check.
- Discovery reads only the first page of each source, and a blocked company can only be scanned again through `watchlist.json`.
- One country per configuration. Just Join IT lists Polish offers only, and WorkRemotely.eu counts EU-wide and EMEA jobs as open to any country, also outside Europe.
- Changing the `radar.json` country never verifies discovered companies again: those already found not eligible, flagged for a manual check or watched keep the verdict for the old country.
- No upgrade path for scores and dossiers made before criteria and sections became configurable, and a `score.json` with the old `weights` object is rejected (copy `config.example/score.json` and `research.json` again).
- Live sources are never exercised by tests. A source that breaks shows up as exit code 2 and a named source in the scan summary.

## How it is built

Spec-driven, by Claude Code agents: see `AGENTS.md`.
