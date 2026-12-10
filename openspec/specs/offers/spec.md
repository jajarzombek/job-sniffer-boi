# offers Specification

## Purpose

Tracks the open offers of the companies the user watches, read straight from each company's ATS, and reports on every scan which offers are new, which are gone and which reappeared.

## Requirements

### Requirement: Watchlist of companies

The system SHALL read the companies to scan from `watchlist.json` in the configuration directory and, after them, from the discovered companies that discovery has made watched. Each watchlist entry names the company, its ATS and its board slug on that ATS. The supported ATS are `ashby`, `greenhouse`, `lever` and `workable`; the slug is the company's board name on that ATS: the Ashby job board name, the Greenhouse board token, the Lever site name or the Workable account subdomain.

#### Scenario: Watched companies are scanned

- **GIVEN** a watchlist with the Ashby companies `n8n` and `resend`, and no watched discovered company
- **WHEN** the user runs `npm run scan`
- **THEN** the scan reads the offers of exactly those two companies

#### Scenario: Watchlist and discovered companies

- **GIVEN** a watchlist with the Ashby company `n8n` and a watched discovered company on Lever
- **WHEN** the user runs `npm run scan`
- **THEN** the scan reads `n8n` first and then the discovered company, and the summary lists both

#### Scenario: Companies on different ATS

- **GIVEN** a watchlist with the Ashby company `n8n` and the Greenhouse company `gitlab`
- **WHEN** the user runs `npm run scan`
- **THEN** the scan reads `n8n` from Ashby and `gitlab` from Greenhouse, and the summary lists both

#### Scenario: Same slug on two ATS

- **GIVEN** a watchlist with the slug `acme` once under `lever` and once under `workable`
- **WHEN** the user runs a scan
- **THEN** the watchlist is valid and both companies are read

#### Scenario: Invalid watchlist

- **GIVEN** a watchlist that is not valid JSON, has an entry without a name or slug, names an unsupported ATS, or repeats an (ats, slug) pair already listed
- **WHEN** the user runs a scan
- **THEN** the scan stops before any request, prints which entry is invalid and why, and exits with code 1

### Requirement: Offers read from the Ashby job board API

The system SHALL read a watched company's offers from the public Ashby job board API, one request per company. Only listed offers count. For each offer it SHALL keep at least the title, department, team, employment type, workplace type, locations, URL, publish time, compensation summary when published, and the plain-text description.

#### Scenario: Company board read

- **GIVEN** a watched Ashby company whose board lists three offers
- **WHEN** a scan runs
- **THEN** the three offers are stored for that company with their title, URL and locations

#### Scenario: Unlisted offer ignored

- **GIVEN** a board response with one offer marked as not listed
- **WHEN** a scan runs
- **THEN** that offer is not stored and not reported

### Requirement: Polite fetching

The system SHALL send requests to one host one at a time, with a delay of at least one second between them, a time limit per request, and a generic User-Agent that carries no personal data.

#### Scenario: Requests are sequential

- **GIVEN** a watchlist with three Ashby companies
- **WHEN** a scan runs
- **THEN** the three requests are sent one after another with at least one second between the end of one and the start of the next

### Requirement: Offer identity and persistence

The system SHALL identify an offer by its ATS and the ATS's own offer id, and SHALL keep offers between scans in a SQLite database in the data directory (`$JOB_SNIFFER_DATA_DIR`, default `data/`). Storing the same offer twice MUST be impossible.

#### Scenario: Same offer on two scans

- **GIVEN** an offer stored by a previous scan
- **WHEN** a new scan reads the same offer again
- **THEN** the database still holds one row for it, with its last-seen time updated

### Requirement: New, gone and reappeared offers

On each scan the system SHALL compare a successfully read company board with the stored offers of that company. An offer not stored before is new. A stored, open offer missing from the board is gone and keeps its row with the time it was found gone. A gone offer that is on the board again has reappeared and is open again. Offers are reported in the summary as set by the hard filter.

#### Scenario: New offer

- **GIVEN** a company with two stored offers, and offers that all pass the hard filter
- **WHEN** its board now lists those two and one more
- **THEN** the scan reports the third offer as new

#### Scenario: Gone offer

- **GIVEN** a company with two stored, open offers that pass the hard filter
- **WHEN** its board now lists only one of them
- **THEN** the scan reports the other as gone and keeps it in the database marked gone

#### Scenario: Reappeared offer

- **GIVEN** an offer marked gone by an earlier scan, that passes the hard filter
- **WHEN** the company's board lists it again
- **THEN** the scan reports it as reappeared and it is open again

#### Scenario: Board with no offers

- **GIVEN** a company with stored, open offers
- **WHEN** its board is read successfully and lists no offers
- **THEN** all its open offers are marked gone and the summary shows 0 offers for that company

#### Scenario: Repeated scan changes nothing

- **GIVEN** a scan that has just finished
- **WHEN** the same scan runs again on the same board responses, ECB rates and filter configuration
- **THEN** it reports no new, gone or reappeared offers and exits with code 0

### Requirement: Failing company does not lose data

When a company's board cannot be read (HTTP error, network error, timeout, or a response that does not have the expected shape), the system SHALL leave that company's stored offers unchanged, name the company and the reason in the summary, and continue with the other companies.

#### Scenario: Board returns an HTTP error

- **GIVEN** a watched company whose board answers with HTTP 404
- **WHEN** a scan runs
- **THEN** none of that company's stored offers is marked gone, the summary names the company with "HTTP 404", the other companies are scanned, and the scan exits with code 2

#### Scenario: Unexpected response shape

- **GIVEN** a board that answers HTTP 200 with a body that is not the expected job board JSON
- **WHEN** a scan runs
- **THEN** the company is reported as failed with a reason naming the response shape, its stored offers stay unchanged, and the scan exits with code 2

### Requirement: Scan summary and exit codes

The scan SHALL print a summary in English: per company the number of open offers, how many pass the hard filter, and counts of new, gone and reappeared offers that pass, then those offers, then the discovery line and outcomes, then the failed companies, sources and verifications with their reasons. Exit code 0 means every source, every verification, every company, the ECB rates and scoring succeeded, 2 means at least one failed, 1 means the scan could not run.

#### Scenario: All companies read

- **GIVEN** a watchlist where every board and the ECB rates are read successfully, every enabled source is read, and every verification and scoring call succeeds
- **WHEN** a scan finishes
- **THEN** the summary lists every company with its counts and the scan exits with code 0

#### Scenario: Failed ECB rates are named

- **GIVEN** the ECB rates cannot be read
- **WHEN** a scan finishes
- **THEN** the summary names the ECB rates with the reason among the failures and the scan exits with code 2

#### Scenario: Failed source is named

- **GIVEN** every board is read but Just Join IT cannot be read
- **WHEN** a scan finishes
- **THEN** the summary names Just Join IT with the reason among the failures and the scan exits with code 2

#### Scenario: Database cannot be opened

- **GIVEN** a data directory that cannot be created or written
- **WHEN** a scan starts
- **THEN** the scan prints the path and the reason, sends no request, and exits with code 1

#### Scenario: Invalid discovery configuration

- **GIVEN** a `discovery.json` that is not valid JSON
- **WHEN** a scan starts
- **THEN** the scan prints the file path and the reason, sends no request, and exits with code 1

### Requirement: Scan on recorded data

`npm run scan:fixtures` SHALL run the same scan against recorded aggregator pages, ATS responses and ECB rates, the configuration in `test/fixtures/` for a country other than Poland, and recorded verification and scoring answers, without network access and without calling `claude -p`, and SHALL never write to the live data directory: it uses `$JOB_SNIFFER_DATA_DIR` when set and a separate fixtures data directory otherwise.

#### Scenario: Fixture scan

- **GIVEN** the fixture watchlist with its recorded responses, one company with no recording and one with a broken response
- **WHEN** the user or an agent runs `npm run scan:fixtures` for the first time
- **THEN** no network request is made and `claude -p` is not called, the recorded offers that pass the hard filter are scored from the recorded answers, the passing ones not disqualified are reported as new, the rejected ones are counted, the other two companies are reported as failed, and the exit code is 2

#### Scenario: Fixture scan discovers companies

- **GIVEN** the recorded aggregator pages and verification answers
- **WHEN** `npm run scan:fixtures` runs for the first time
- **THEN** the summary shows at least one newly watched company whose offers are read in the same scan, one blocked intermediary, one company to check manually, one company not eligible in the fixture country, and one failed verification named among the failures

#### Scenario: Fixture scan ignores the live filter configuration

- **GIVEN** a `config/` directory and a `JOB_SNIFFER_CONFIG_DIR` whose files differ from the fixture ones
- **WHEN** `npm run scan:fixtures` runs
- **THEN** verdicts, scores and discovery follow the fixture configuration and profile

#### Scenario: Live data is untouched

- **GIVEN** a live database in `data/`
- **WHEN** `npm run scan:fixtures` runs without `JOB_SNIFFER_DATA_DIR`
- **THEN** the live database is not opened or changed

### Requirement: Summary lists only offers that pass

The scan summary SHALL list each new and reappeared offer that passes the hard filter and is not disqualified by its score with its title, company and URL (and its weighted score when scored), and each gone offer whose last verdict was not `reject` with its title and company. It SHALL state how many new and reappeared offers the hard filter rejected and how many were disqualified, leaving out each line when its count is zero.

#### Scenario: Rejected offers are counted, not listed

- **GIVEN** a board with three new offers, of which one passes the hard filter
- **WHEN** a scan finishes
- **THEN** the summary lists only the passing offer under new offers and states that two new or reappeared offers were rejected by the hard filter

#### Scenario: Disqualified offer is counted, not listed

- **GIVEN** two new offers that pass the hard filter, one scored with the disqualifier `intermediary`
- **WHEN** a scan finishes
- **THEN** the summary lists only the other offer, with its weighted score, and states that one new or reappeared offer was disqualified

#### Scenario: Gone offer that was rejected

- **GIVEN** a stored open offer with verdict `reject`
- **WHEN** its board no longer lists it
- **THEN** the offer is marked gone in the database and the summary does not list it

### Requirement: Offers read from the Greenhouse job board API

The system SHALL read a watched Greenhouse company's offers from the public Greenhouse job board API with one request per company and no request per offer. Every offer on the board counts. It SHALL keep the fields kept for Ashby where Greenhouse gives them: the job's location first and its offices after it, the description as plain text, and the pay range only when the board response includes one. An offer whose location or office names remote work counts as marked remote.

#### Scenario: Greenhouse board read

- **GIVEN** a watched Greenhouse company whose board lists three offers with HTML descriptions
- **WHEN** a scan runs
- **THEN** the three offers are stored for that company with their title, URL and locations, and descriptions in plain text without HTML markup

#### Scenario: Remote location on Greenhouse

- **GIVEN** a Greenhouse offer located in "Remote, EMEA"
- **WHEN** a scan reads its board
- **THEN** the offer is stored as marked remote and the remote rule passes it

#### Scenario: No remote word on Greenhouse

- **GIVEN** a Greenhouse offer located in "Warsaw, Poland" with no office that names remote work
- **WHEN** a scan reads its board
- **THEN** the remote rule passes it with outcome `unknown`

#### Scenario: Greenhouse board without pay ranges

- **GIVEN** a Greenhouse board response whose offers carry no pay range
- **WHEN** a scan reads it
- **THEN** no further request is sent for those offers and the salary rule passes them with outcome `unknown`

#### Scenario: Greenhouse pay range in the board response

- **GIVEN** a Greenhouse offer whose board entry carries a pay range from 150 000 to 200 000 USD and an ECB rate of 1.25 USD per EUR
- **WHEN** a scan reads its board
- **THEN** the salary rule counts its upper bound as 160 000 EUR a year

### Requirement: Offers read from the Lever postings API

The system SHALL read a watched Lever company's offers from the public Lever postings API with one request per company. Every posting in the response counts. It SHALL keep the fields kept for Ashby where Lever gives them: the posting's location first and its other locations after it, the workplace type, the salary range with its interval when published, and the description with its lists as plain text. A workplace type of "unspecified" counts as no workplace type.

#### Scenario: Lever board read

- **GIVEN** a watched Lever company whose postings API lists two postings
- **WHEN** a scan runs
- **THEN** the two offers are stored for that company with their title, URL, locations and plain-text description

#### Scenario: Hybrid posting on Lever

- **GIVEN** a Lever posting with workplace type "hybrid"
- **WHEN** a scan reads its board
- **THEN** the offer is stored with verdict `reject` and a reason naming the remote rule

#### Scenario: Unspecified workplace type on Lever

- **GIVEN** a Lever posting with workplace type "unspecified"
- **WHEN** a scan reads its board
- **THEN** the remote rule passes it with outcome `unknown`

#### Scenario: Lever salary range

- **GIVEN** a Lever posting with a salary range from 45 to 50 EUR per hour
- **WHEN** a scan reads its board
- **THEN** the salary rule counts its upper bound as 104 000 EUR a year and passes it at a minimum of 70000

#### Scenario: Lever salary interval that cannot be converted

- **GIVEN** a Lever posting whose salary range is given per day
- **WHEN** a scan reads its board
- **THEN** the salary rule passes it with outcome `unknown`

### Requirement: Offers read from the Workable job widget API

The system SHALL read a watched Workable company's offers from Workable's public job widget API, which needs no key, with one request per company. Every job in the response counts. It SHALL keep the fields kept for Ashby where Workable gives them: the job's visible locations, primary first, the description as plain text, and Workable's telecommuting flag as the remote flag. Workable publishes no pay in this API.

#### Scenario: Workable board read

- **GIVEN** a watched Workable company whose widget lists two jobs
- **WHEN** a scan runs
- **THEN** the two offers are stored for that company with their title, URL, locations and plain-text description

#### Scenario: Job not marked as telecommuting

- **GIVEN** a Workable job whose telecommuting flag is false
- **WHEN** a scan reads its board
- **THEN** the offer is stored with verdict `reject` and a reason naming the remote rule

#### Scenario: Hidden location on Workable

- **GIVEN** a Workable job with one visible and one hidden location
- **WHEN** a scan reads its board
- **THEN** only the visible location is stored for the offer

#### Scenario: No pay on Workable

- **GIVEN** a Workable job
- **WHEN** a scan reads its board
- **THEN** the salary rule passes it with outcome `unknown`

### Requirement: Response shape checked for every ATS

For every ATS, the system SHALL treat a board response without the expected list of offers, an offer without an id or title, or an offer URL that is not https as a board that cannot be read, so that company fails as described in "Failing company does not lose data".

#### Scenario: Unexpected Greenhouse, Lever or Workable response

- **GIVEN** a watched Greenhouse, Lever or Workable company whose board answers HTTP 200 with a body that is not that ATS's expected JSON
- **WHEN** a scan runs
- **THEN** the company is reported as failed with its ATS and a reason naming the response shape, its stored offers stay unchanged, and the scan exits with code 2

#### Scenario: Offer URL that is not https

- **GIVEN** a Lever posting whose URL starts with `http://`
- **WHEN** a scan reads its board
- **THEN** the company is reported as failed with a reason naming the response shape and none of its offers is written

### Requirement: Scoring in the summary

The scan summary SHALL include one scoring line with how many offers were scored, wait for a later scan and failed. Each offer that could not be scored SHALL be named with its company and reason among the failures, and so SHALL a missing `profile.md`.

#### Scenario: Failed scoring is named

- **GIVEN** one offer whose scoring answer fails the schema
- **WHEN** a scan finishes
- **THEN** the summary names that offer with its company and the reason among the failures and the scan exits with code 2

### Requirement: Research queue in the summary

The scan summary SHALL include one line with the number of companies on the research queue after the scan and how to research them (`npm run research`). The line SHALL not change the exit code.

#### Scenario: Companies waiting for research

- **GIVEN** a scan after which three companies are on the research queue
- **WHEN** the scan finishes
- **THEN** the summary has the line `Research queue: 3 companies waiting. Run npm run research to research them.` and the exit code follows the other rules only

#### Scenario: Empty queue

- **GIVEN** a scan after which no company is on the research queue
- **WHEN** the scan finishes
- **THEN** the summary has the line `Research queue: 0 companies waiting.`
