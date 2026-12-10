# dashboard Specification

## Purpose

A local view in the browser of the offers job-sniffer-boi has stored: which offers are open, at which company, where and for what pay, and which ones the most recent scan found; the user's own status and note per offer, and a request to research a company.

## Requirements

### Requirement: Local server on the loopback address

`npm run dashboard` SHALL start an HTTP server that listens on `127.0.0.1` only. The port SHALL come from `$PORT`, default 4321 when unset or empty; `0` lets the system pick a free port. Once listening, the dashboard SHALL print the URL it serves, including the actual port, to stdout.

#### Scenario: Default port

- **GIVEN** a data directory with a database created by a scan, and no `PORT` set
- **WHEN** the user runs `npm run dashboard`
- **THEN** stdout shows `http://127.0.0.1:4321/` and a `GET` of that URL answers with status 200

#### Scenario: Port chosen by the system

- **GIVEN** a data directory with a database created by a scan
- **WHEN** the dashboard starts with `PORT=0`
- **THEN** stdout shows `http://127.0.0.1:<port>/` with the port actually bound, and that URL answers with status 200

#### Scenario: Not reachable on other interfaces

- **GIVEN** a running dashboard
- **WHEN** a client connects to the machine's non-loopback address on the same port
- **THEN** the connection is refused

### Requirement: Startup failures

The dashboard SHALL exit with code 1 and a message on stderr, without serving any request, when `$PORT` is not an integer from 0 to 65535, when the port is already in use, or when the command gets any argument.

#### Scenario: Invalid port

- **GIVEN** `PORT=http`
- **WHEN** the user runs `npm run dashboard`
- **THEN** stderr names the invalid value and the command exits with code 1

#### Scenario: Port in use

- **GIVEN** another process listening on `127.0.0.1:4321`
- **WHEN** the dashboard starts with `PORT=4321`
- **THEN** stderr says that port 4321 is in use and the command exits with code 1

#### Scenario: Unexpected argument

- **WHEN** the user runs `node src/cli.ts dashboard --fixtures`
- **THEN** stderr shows the usage of the `dashboard` command and the command exits with code 1

### Requirement: Database is opened, never created

The dashboard SHALL open `jobs.db` in the data directory (`$JOB_SNIFFER_DATA_DIR`, default `data/`) and apply any migration the database lacks. It SHALL NOT create the data directory or the database. A database that does not exist or was never set up by a scan SHALL stop the dashboard with exit code 1 and a message naming the path and how to create it. Reading a page SHALL NOT change any stored data; only the write requests do.

#### Scenario: No database yet

- **GIVEN** a data directory without `jobs.db`
- **WHEN** the user runs `npm run dashboard`
- **THEN** stderr names the missing database path and suggests `npm run scan` or `npm run scan:fixtures`, the command exits with code 1, and no `jobs.db` file has been created

#### Scenario: Database left unchanged

- **GIVEN** a database created by a scan with the current schema
- **WHEN** the dashboard serves the offer list, an offer detail, a company page and an error, and is then stopped
- **THEN** every table holds the same rows as before the dashboard started

#### Scenario: Database from an older schema

- **GIVEN** a database created by a scan before statuses existed
- **WHEN** the dashboard starts
- **THEN** it serves the offer list with every offer at status `new`, and a status can be saved

#### Scenario: Database from a newer schema

- **GIVEN** a database that a later version of the scan has migrated beyond the schema this version knows
- **WHEN** the dashboard starts
- **THEN** it serves the offer list without changing the schema

### Requirement: Stopping the dashboard

The dashboard SHALL keep serving until it receives `SIGINT` or `SIGTERM`, then close the server and the database and exit with code 0.

#### Scenario: Ctrl+C

- **GIVEN** a running dashboard
- **WHEN** it receives `SIGINT`
- **THEN** it stops accepting connections and exits with code 0

### Requirement: Offer list

`GET /` SHALL answer with an HTML page listing the open offers of every company, sorted as in "Sorted by weighted score". Each row SHALL show the weighted score (a dash when unscored), the title linking to the offer page, the company, the shortened locations, the compensation text (a dash when none), the user's status, the first-seen date (`YYYY-MM-DD`, UTC) and the short posting link. The page SHALL state how many offers it shows.

#### Scenario: Offers listed

- **GIVEN** a database with two open offers at n8n and one at Resend
- **WHEN** a client requests `GET /`
- **THEN** the answer is status 200 HTML with three offer rows, each with weighted score or a dash, title, company, locations, compensation text or a dash, status, first-seen date and a posting link, and the page says it shows 3 offers

#### Scenario: Empty database

- **GIVEN** a database created by a scan that stored no offers
- **WHEN** a client requests `GET /`
- **THEN** the answer is status 200 HTML saying that no offers match

### Requirement: New since the last scan

The offer list SHALL mark an offer as new when it was first seen at or after the start of the most recent scan recorded in the database. The page SHALL show when that scan started and how many listed offers are new. With no scan recorded, no offer is marked new.

#### Scenario: Offer found by the last scan

- **GIVEN** offer A first seen by a scan on 2026-12-01 and offer B first seen by a later scan on 2026-12-03, the most recent one
- **WHEN** a client requests `GET /`
- **THEN** offer B is marked new, offer A is not, and the page names the 2026-12-03 scan and 1 new offer

#### Scenario: Scan that found nothing new

- **GIVEN** a most recent scan that stored no new offer
- **WHEN** a client requests `GET /`
- **THEN** no offer is marked new

### Requirement: Gone offers hidden by default

The offer list SHALL leave out offers marked gone. With the query parameter `gone=1` it SHALL include them, each marked gone with the date it was found gone.

#### Scenario: Gone offer hidden

- **GIVEN** one open and one gone offer
- **WHEN** a client requests `GET /`
- **THEN** only the open offer is listed

#### Scenario: Gone offers shown on request

- **GIVEN** one open and one gone offer
- **WHEN** a client requests `GET /?gone=1`
- **THEN** both offers are listed and the gone one is marked gone with its date

### Requirement: Filter by company

The offer list SHALL offer a choice of every stored company, by name. The query parameter `company=<id>` SHALL limit the list to that company's offers; an empty value means all companies. The filter form SHALL keep the chosen values when the page is shown again.

#### Scenario: One company

- **GIVEN** offers at n8n and at Resend
- **WHEN** a client requests `GET /?company=<id of n8n>`
- **THEN** only n8n offers are listed and n8n is the selected company in the filter form

#### Scenario: Company without offers

- **GIVEN** a company id that has no offers, or that no company has
- **WHEN** a client requests `GET /?company=<that id>`
- **THEN** the answer is status 200 HTML saying that no offers match

### Requirement: Filter by text in the title

The query parameter `q` SHALL limit the offer list to offers whose title contains the given text, ignoring case. Leading and trailing spaces are ignored; an empty value means no text filter. The text filter combines with the company and gone filters.

#### Scenario: Case-insensitive match

- **GIVEN** offers titled "Senior Backend Engineer" and "Product Designer"
- **WHEN** a client requests `GET /?q=backend`
- **THEN** only "Senior Backend Engineer" is listed and the text field shows `backend`

#### Scenario: Combined filters

- **GIVEN** backend offers at n8n and at Resend
- **WHEN** a client requests `GET /?company=<id of n8n>&q=backend`
- **THEN** only the n8n backend offer is listed

### Requirement: Invalid filter input

The dashboard SHALL answer status 400 with the JSON error shape when `company` is not empty and not a positive integer, when `q` is longer than 200 characters, when `gone`, `disqualified` or `filtered` is present with a value other than `1` or empty, or when `status` is present with a value other than `new`, `interesting`, `applied`, `rejected` or empty. Other query parameters SHALL be ignored.

#### Scenario: Company that is not a number

- **WHEN** a client requests `GET /?company=abc`
- **THEN** the answer is status 400 with `{ "error": { "code": "invalid_company", "message": "<text>" } }`

#### Scenario: Text filter too long

- **WHEN** a client requests `GET /` with a `q` of 201 characters
- **THEN** the answer is status 400 with the error code `invalid_query`

#### Scenario: Invalid disqualified flag

- **WHEN** a client requests `GET /?disqualified=yes`
- **THEN** the answer is status 400 with the error code `invalid_disqualified`

#### Scenario: Invalid filtered flag

- **WHEN** a client requests `GET /?filtered=true`
- **THEN** the answer is status 400 with the error code `invalid_filtered`

#### Scenario: Invalid status filter

- **WHEN** a client requests `GET /?status=done`
- **THEN** the answer is status 400 with the error code `invalid_status`

### Requirement: Offer detail

`GET /offers/<id>` SHALL answer with an HTML page for that offer, open or gone: company, title, all locations in full, compensation text, posting link, department, team, employment type, workplace type, publish date, first-seen and last-seen dates, the gone date when gone, the hard filter section, a form with the user's status and note and the date they were last saved, the score section, and the plain-text description with its line breaks kept. A missing field is shown as a dash.

#### Scenario: Open offer

- **GIVEN** a stored offer with a description of two paragraphs
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the answer is status 200 HTML with its fields, its hard filter section, its status and note form, and both paragraphs of the description

#### Scenario: Full location list

- **GIVEN** an offer whose stored locations are `["Cyprus; Finland; Ireland; Malta", "Poland"]`
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page shows `Cyprus; Finland; Ireland; Malta, Poland` in full, with no `more` text

#### Scenario: Gone offer

- **GIVEN** an offer marked gone on 2026-12-02
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page marks it gone since 2026-12-02 and still offers the status and note form

#### Scenario: Unknown offer

- **WHEN** a client requests `GET /offers/999999` and no offer has that id
- **THEN** the answer is status 404 with the error code `offer_not_found`

### Requirement: Untrusted text is escaped

Every stored text the dashboard renders (company names, titles, locations, compensation, descriptions, the user's notes and all other offer fields) and every query value it echoes SHALL be HTML-escaped, so that no stored or requested text can add markup, attributes or scripts to a page.

#### Scenario: Markup in an offer title

- **GIVEN** an offer whose title is `<script>alert(1)</script>` and whose compensation is `"><img src=x onerror=alert(1)>`
- **WHEN** a client requests `GET /` and `GET /offers/<its id>`
- **THEN** both pages contain the text escaped (`&lt;script&gt;`, `&quot;&gt;&lt;img`) and no `<script` or `<img` element

#### Scenario: Markup in the text filter

- **WHEN** a client requests `GET /?q=%22%3E%3Cscript%3E`
- **THEN** the text field shows the value escaped and the page has no `<script` element

#### Scenario: Markup in a note

- **GIVEN** an offer whose saved note is `</textarea><script>alert(1)</script>`
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the note field shows the text escaped (`&lt;/textarea&gt;&lt;script&gt;`) and the page has no `<script` element

### Requirement: Only https links to postings

The dashboard SHALL render an offer's posting URL as a link only when it is an absolute `https` URL. Posting links SHALL carry `rel="noopener noreferrer"`. On the offer list the link text is the ATS name (see "Offer list"); a URL that is not `https` SHALL be shown there as the text `Link not https`, with the escaped URL in its `title` attribute and no link. On the offer page the link text is the URL itself, and a URL that is not `https` SHALL be shown as escaped text without a link.

#### Scenario: https posting

- **GIVEN** an offer with URL `https://jobs.ashbyhq.com/n8n/123`
- **WHEN** a client requests `GET /`
- **THEN** the row links to that URL with `rel="noopener noreferrer"`

#### Scenario: Non-https URL in the database

- **GIVEN** an offer whose stored URL is `javascript:alert(1)`
- **WHEN** a client requests `GET /` and `GET /offers/<its id>`
- **THEN** neither page has a link with that URL, the list shows `Link not https` with the URL escaped in a `title` attribute, and the offer page shows the URL as text

### Requirement: Restrictive response headers

Every response SHALL carry `Content-Security-Policy` that allows no scripts, no external resources and no framing (`default-src 'none'`, styles only from the dashboard itself, forms only to the dashboard itself, `frame-ancestors 'none'`, `base-uri 'none'`), plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and `Cache-Control: no-store`. Pages SHALL contain no script and reference no external asset; their only stylesheet is `GET /style.css`, served by the dashboard.

#### Scenario: Headers on a page

- **WHEN** a client requests `GET /`
- **THEN** the response carries those headers, `Content-Type: text/html; charset=utf-8`, and the HTML has no `<script` element and no `http:` or `https:` URL other than posting links

#### Scenario: Headers on an error

- **WHEN** a client requests `GET /nope`
- **THEN** the 404 JSON response carries the same security headers and `Content-Type: application/json; charset=utf-8`

#### Scenario: Headers on a redirect

- **WHEN** a valid status save is answered with 303
- **THEN** the response carries the same security headers

### Requirement: Methods per route

The dashboard SHALL accept `GET` on the page, stylesheet and detail routes and `POST` only on `/offers/<id>/tracking` and `/companies/<id>/research`. Any other method on a known route SHALL be answered with status 405, an `Allow` header naming the one accepted method and the JSON error code `method_not_allowed`, without reading the body or changing data. An unknown path SHALL be answered 404 whatever the method.

#### Scenario: POST refused

- **WHEN** a client sends `POST /` with a body
- **THEN** the answer is status 405 with `Allow: GET` and the error code `method_not_allowed`

#### Scenario: GET of a write route refused

- **WHEN** a client sends `GET /offers/<id>/tracking` or `GET /companies/<id>/research`
- **THEN** the answer is status 405 with `Allow: POST` and the error code `method_not_allowed`

#### Scenario: Other methods refused

- **WHEN** a client sends `PUT /offers/<id>/tracking` or `DELETE /offers/<id>`
- **THEN** the answer is status 405 with the `Allow` header of that route and nothing is changed

#### Scenario: Unknown path with POST

- **WHEN** a client sends `POST /nope`
- **THEN** the answer is status 404 with the error code `not_found`

### Requirement: Host header check

The dashboard SHALL answer status 403 with the JSON error code `forbidden_host` to any request, whatever its method, whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` for the port it is bound to, so that a web page that rebinds its own domain name to `127.0.0.1` can neither read nor write through the dashboard. This check SHALL come before every other.

#### Scenario: Foreign host name

- **GIVEN** a dashboard on port 4321
- **WHEN** a client sends `GET /` with `Host: evil.example:4321`
- **THEN** the answer is status 403 with the error code `forbidden_host` and no offer data

#### Scenario: localhost accepted

- **GIVEN** a dashboard on port 4321
- **WHEN** a client sends `GET /` with `Host: localhost:4321`
- **THEN** the answer is status 200

#### Scenario: Foreign host on a write

- **GIVEN** a dashboard on port 4321
- **WHEN** a client posts a valid form, `Origin` and token to `/offers/<id>/tracking` with `Host: evil.example:4321`
- **THEN** the answer is status 403 with the error code `forbidden_host` and nothing is stored

### Requirement: Error responses

Unknown paths SHALL answer status 404 with the error code `not_found`. A failure while answering a request SHALL answer status 500 with the error code `internal_error` and a generic message that holds no stack trace, path or SQL, and SHALL log the failure to stderr. The server SHALL keep serving after a 500. Every error uses the shape `{ "error": { "code": "<snake_case>", "message": "<text>" } }`.

#### Scenario: Unknown path

- **WHEN** a client requests `GET /offers/abc` or `GET /index.html`
- **THEN** the answer is status 404 with the error code `not_found`

#### Scenario: Database failure

- **GIVEN** a running dashboard whose database read fails while answering
- **WHEN** a client requests `GET /`
- **THEN** the answer is status 500 with the error code `internal_error`, stderr holds the reason, and a following request is still answered

### Requirement: Disqualified offers hidden by default

The offer list SHALL leave out offers whose score lists a disqualifier, and only those. With the query parameter `disqualified=1` it SHALL include them, each marked disqualified with the names of its disqualifiers. No rating counts as a disqualifier. This filter combines with the company, text and gone filters.

#### Scenario: Disqualified offer hidden

- **GIVEN** one scored offer without disqualifiers and one with `intermediary`
- **WHEN** a client requests `GET /`
- **THEN** only the offer without disqualifiers is listed

#### Scenario: Disqualified offers shown on request

- **GIVEN** the same two offers
- **WHEN** a client requests `GET /?disqualified=1`
- **THEN** both are listed and the second is marked disqualified: intermediary

#### Scenario: Low rating is not a disqualifier

- **GIVEN** a scored offer with no disqualifiers and a `stack` rating of 1
- **WHEN** a client requests `GET /`
- **THEN** the offer is listed and not marked disqualified

### Requirement: Dashboard reads the score configuration

The dashboard SHALL read `radar.json`, `score.json` and `research.json` from the configuration directory at startup, to compute weighted scores, to name the criteria and to name the country and the extra sections in dossier headings. A missing or invalid file SHALL stop it with exit code 1 before it listens, naming the file and the problem.

#### Scenario: Invalid score configuration

- **GIVEN** a `score.json` whose weights sum to 110
- **WHEN** the user runs `npm run dashboard`
- **THEN** it prints the file path and the problem, does not listen, and exits with code 1

#### Scenario: Invalid radar configuration

- **GIVEN** a `radar.json` without `currency`
- **WHEN** the user runs `npm run dashboard`
- **THEN** it prints the file path and the missing key, does not listen, and exits with code 1

#### Scenario: Invalid research configuration

- **GIVEN** a `research.json` whose extra section has an empty heading
- **WHEN** the user runs `npm run dashboard`
- **THEN** it prints the file path and the problem, does not listen, and exits with code 1

### Requirement: Sorted by weighted score

The offer list SHALL put the highest weighted score first, unscored offers after scored ones, and newest first seen first within equal scores.

#### Scenario: Sorted by weighted score

- **GIVEN** offer A with weighted score 62, offer B with 88 and offer C unscored and first seen last
- **WHEN** a client requests `GET /`
- **THEN** the rows are B, A, C

### Requirement: Score on the offer detail

The offer page SHALL show the weighted score, each stored criterion with its rating, its current weight (a dash for a criterion no longer configured) and its reason, each disqualifier with its reason, and the scoring date, or say the offer is not scored. When the stored score lacks a configured criterion, the page SHALL say it was scored with other criteria and will be scored again, instead of a weighted score.

#### Scenario: Scored offer

- **GIVEN** a `score.json` with four criteria and an offer scored on them with the user-defined disqualifier `travel`
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page shows the weighted score, four criteria with rating, weight and reason, and the `travel` disqualifier with its reason

#### Scenario: Scored with other criteria

- **GIVEN** an offer scored on `stack`, `salary` and `product_interest`, and a `score.json` with `stack`, `salary` and `stability`
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page shows no weighted score and says the offer was scored with other criteria, and lists the three stored ratings with a dash as the weight of `product_interest`

### Requirement: Company page

`GET /companies/<id>` SHALL answer with an HTML page for that company: its name, its open offers that pass the hard filter linking to their offer pages, and its research status, which is one of: researched (with the findings date, the pros-and-cons date, the model and the dossier file name), queued (since when, whether requested, the number of failed attempts and the last failure reason), or not researched.

#### Scenario: Queued company

- **GIVEN** a company queued on 2026-12-03 whose research failed once with "claude -p timed out after 600000 ms"
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the answer is status 200 HTML saying the company is queued since 2026-12-03 with one failed attempt and that reason

#### Scenario: Database before research

- **GIVEN** a database created by a scan before the research queue existed
- **WHEN** a client requests `GET /companies/<id of a stored company>`
- **THEN** the answer is status 200 HTML saying the company is not researched

#### Scenario: Unknown company

- **WHEN** a client requests `GET /companies/999999` and no company has that id
- **THEN** the answer is status 404 with the error code `company_not_found`

#### Scenario: Not a company id

- **WHEN** a client requests `GET /companies/abc`
- **THEN** the answer is status 404 with the error code `not_found`

### Requirement: Dossier on the company page

For a researched company, the company page SHALL show the stored dossier: summary, website, the fixed and configured extra sections in prompt order with their claims and numbered sources, and "Pros and cons for you" with the pros and the cons. It SHALL be rendered from the stored answers, not from the Markdown file. A configured section absent from the stored findings SHALL read "Not researched yet."; a stored section no longer configured SHALL not be shown. Headings SHALL be HTML-escaped.

#### Scenario: Researched company

- **GIVEN** a researched company with three claims under "Funding and revenue" and two pros and two cons
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page shows the summary, every fixed and configured section heading, the three funding claims each with its source numbers, the source list, and the two pros and two cons under "Pros and cons for you"

#### Scenario: Section added after research

- **GIVEN** a company researched before the extra section `on_call` was added to `research.json`
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page shows the `on_call` heading with "Not researched yet."

### Requirement: Dossier text is escaped and links are https only

Every dossier text the dashboard renders (summary, claims, pros, cons, failure reasons) SHALL be HTML-escaped. A source URL or website SHALL be rendered as a link only when it is an absolute `https` URL, with `rel="noopener noreferrer"`; any other value SHALL be shown as escaped text.

#### Scenario: Markup in a claim

- **GIVEN** a stored claim `<script>alert(1)</script>` and a stored pro `"><img src=x onerror=alert(1)>`
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page contains both texts escaped and no `<script` or `<img` element

#### Scenario: Non-https source in the database

- **GIVEN** a stored source URL `javascript:alert(1)`
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page has no link with that URL and shows it as text

### Requirement: Research status on the offer detail

The offer page SHALL link to its company's page and state the company's research status in one line: researched with the findings date, queued, or not researched.

#### Scenario: Offer of a researched company

- **GIVEN** an offer whose company was researched on 2026-12-03
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page links to `/companies/<company id>` and says the company was researched on 2026-12-03

### Requirement: Offer status and note

Every offer SHALL have a status, one of `new`, `interesting`, `applied` and `rejected`, and a note of at most 4000 characters. An offer the user never saved has status `new` and an empty note. They SHALL change only when the user saves them; a scan, the hard filter, scoring and research SHALL never change them.

#### Scenario: Untouched offer

- **GIVEN** an offer stored by a scan and never saved by the user
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page shows status `new` and an empty note

#### Scenario: Status kept when the offer goes and comes back

- **GIVEN** an offer with status `applied` and the note "Sent CV on 2026-12-04"
- **WHEN** a scan marks it gone and a later scan finds it on the board again
- **THEN** `GET /offers/<its id>` still shows status `applied` and that note

#### Scenario: Status kept when the verdict changes

- **GIVEN** an offer with status `interesting` that passed the hard filter
- **WHEN** a scan with a changed `filter.json` rejects it and a rescore disqualifies it
- **THEN** its status is still `interesting`

### Requirement: Saving status and note

`POST /offers/<id>/tracking` with the form fields `status`, `note` and `token` SHALL store the status and the note for that offer, open or gone, with the time of the save, and answer status 303 with `Location: /offers/<id>`. Line breaks sent as CR LF SHALL be stored as LF. The write SHALL pass the checks of "Write requests are checked" first.

#### Scenario: Status and note saved

- **GIVEN** an open offer and its page's form token
- **WHEN** a client posts `status=applied`, a two-line note and the token with a matching `Origin`
- **THEN** the answer is status 303 to `/offers/<id>`, and the offer page then shows status `applied`, both lines of the note and the date of the save

#### Scenario: Note cleared

- **GIVEN** an offer with a note
- **WHEN** a client posts `status=interesting`, an empty `note` and the token
- **THEN** the offer page shows status `interesting` and an empty note

#### Scenario: Unknown status

- **WHEN** a client posts `status=done` with a valid token
- **THEN** the answer is status 400 with the error code `invalid_status` and the stored status is unchanged

#### Scenario: Note too long or missing

- **WHEN** a client posts a valid status with a note of 4001 characters, or with no `note` field
- **THEN** the answer is status 400 with the error code `invalid_note` and nothing is stored

#### Scenario: Unknown offer

- **WHEN** a client posts a valid form to `/offers/999999/tracking` and no offer has that id
- **THEN** the answer is status 404 with the error code `offer_not_found`

### Requirement: Status in the offer list

Each row of the offer list SHALL show the offer's status. The query parameter `status` SHALL limit the list to offers with that status; without it, or with an empty value, offers with status `rejected` SHALL be left out. The status filter combines with the company, text, gone and disqualified filters and the filter form SHALL keep the chosen value.

#### Scenario: Rejected offers hidden by default

- **GIVEN** three open offers with status `new`, `applied` and `rejected`
- **WHEN** a client requests `GET /`
- **THEN** only the `new` and `applied` offers are listed, each with its status

#### Scenario: One status

- **GIVEN** the same three offers
- **WHEN** a client requests `GET /?status=rejected`
- **THEN** only the `rejected` offer is listed and `rejected` is selected in the filter form

#### Scenario: Status combined with gone

- **GIVEN** an open offer and a gone offer, both with status `applied`
- **WHEN** a client requests `GET /?status=applied` and then `GET /?status=applied&gone=1`
- **THEN** the first lists only the open offer and the second lists both

### Requirement: Research now

`POST /companies/<id>/research` with the form field `token` SHALL put the company on the research queue as requested (see the research capability) and answer status 303 with `Location: /companies/<id>`. It SHALL make no `claude -p` call. A company whose ATS has no public board URL SHALL be refused with status 400 and the error code `research_unsupported`. The write SHALL pass the checks of "Write requests are checked" first.

#### Scenario: Research requested

- **GIVEN** a company that is not on the research queue and its page's form token
- **WHEN** a client posts the token to `/companies/<its id>/research` with a matching `Origin`
- **THEN** the answer is status 303 to `/companies/<its id>`, `claude -p` is not called, and the company page then says research was requested on that date and that `npm run research` researches it

#### Scenario: Requested twice

- **GIVEN** a company already requested on 2026-12-03
- **WHEN** the request is posted again on 2026-12-04
- **THEN** the answer is status 303 and the company page still says requested on 2026-12-03

#### Scenario: Unknown company

- **WHEN** a client posts a valid token to `/companies/999999/research` and no company has that id
- **THEN** the answer is status 404 with the error code `company_not_found`

#### Scenario: Company without a public board

- **GIVEN** a stored company on an ATS job-sniffer-boi has no board URL for
- **WHEN** a client posts a valid token to `/companies/<its id>/research`
- **THEN** the answer is status 400 with the error code `research_unsupported` and the queue is unchanged

### Requirement: Research now form on the company page

The company page SHALL show a "Research now" form that posts to `/companies/<id>/research`, unless research of that company is already requested and not yet done, or its ATS has no public board URL. A requested company's page SHALL say that `npm run research` researches it.

#### Scenario: Form shown

- **GIVEN** a researched company that is not on the queue
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page has a "Research now" form posting to `/companies/<its id>/research`

#### Scenario: Research already requested

- **GIVEN** a company whose research was requested and not yet done
- **WHEN** a client requests `GET /companies/<its id>`
- **THEN** the page says research was requested and that `npm run research` researches it, and has no "Research now" form

### Requirement: Write requests are checked

Before any write, the dashboard SHALL refuse a `POST` whose `Origin` is not `http://127.0.0.1:<port>` or `http://localhost:<port>` for its bound port (403 `forbidden_origin`), whose `Content-Type` is not `application/x-www-form-urlencoded` (415 `unsupported_media_type`), whose body exceeds 65536 bytes (413 `body_too_large`), or whose `token` does not equal the token of the running dashboard (403 `invalid_token`). A refused write SHALL change nothing.

#### Scenario: Missing or foreign Origin

- **WHEN** a client posts a valid form to `/offers/<id>/tracking` with no `Origin`, with `Origin: null`, with `Origin: https://evil.example` or with `Origin: http://127.0.0.1:<another port>`
- **THEN** each answer is status 403 with the error code `forbidden_origin` and the offer's status is unchanged

#### Scenario: Wrong content type

- **WHEN** a client posts the same fields as `application/json` or `multipart/form-data`
- **THEN** the answer is status 415 with the error code `unsupported_media_type`

#### Scenario: Body too large

- **WHEN** a client posts a form body of 65537 bytes, with or without a `Content-Length` header
- **THEN** the answer is status 413 with the error code `body_too_large` and nothing is stored

#### Scenario: Missing or stale token

- **GIVEN** a form token copied from a page served before the dashboard was restarted
- **WHEN** a client posts with that token, or with no token
- **THEN** the answer is status 403 with the error code `invalid_token`, the message says to reload the page, and nothing is stored

#### Scenario: Token never in a URL

- **WHEN** a client requests the offer page and the company page
- **THEN** each form that writes uses `method="post"`, carries the token in a hidden field, and no link or form action contains the token

### Requirement: Offers rejected by the hard filter hidden by default

The offer list SHALL leave out offers whose stored hard-filter verdict is `reject`. With the query parameter `filtered=1` it SHALL include them, each marked as filtered out with the rules that rejected it, and a passing row SHALL name the rules whose outcome was `unknown`. Offers with no stored verdict SHALL be listed as if they passed. The filter form SHALL have a `filtered` checkbox that keeps its state. This filter combines with every other list filter.

#### Scenario: Rejected offer hidden

- **GIVEN** one open offer with verdict `pass`, one with verdict `reject` and reasons for the rules `remote` and `salary`, and one with no stored verdict
- **WHEN** a client requests `GET /`
- **THEN** the offers with verdict `pass` and with no verdict are listed and the rejected one is not

#### Scenario: Rejected offers shown on request

- **GIVEN** the same three offers
- **WHEN** a client requests `GET /?filtered=1`
- **THEN** all three are listed, the rejected one is marked filtered out with `remote` and `salary`, and the `filtered` checkbox is checked

#### Scenario: Unknown data shown on a passing offer

- **GIVEN** an offer with verdict `pass` and a reason with outcome `unknown` for the rule `salary`
- **WHEN** a client requests `GET /`
- **THEN** the offer is listed and its row names `salary` as unknown

### Requirement: Count of offers hidden by the hard filter

Without `filtered=1`, the offer list SHALL state how many offers the hard filter hides, counting only the rejected offers that every other filter would list. With `filtered=1` it SHALL state no hidden count.

#### Scenario: Hidden count stated

- **GIVEN** one open offer with verdict `pass` and one with verdict `reject`
- **WHEN** a client requests `GET /` and then `GET /?filtered=1`
- **THEN** the first page says 1 offer is hidden by the hard filter and the second names no hidden count

#### Scenario: Hidden count follows the other filters

- **GIVEN** a rejected offer at n8n and a rejected offer at Resend
- **WHEN** a client requests `GET /?company=<id of n8n>`
- **THEN** the page says 1 offer is hidden by the hard filter

### Requirement: Shortened locations in the offer list

Each stored location of an offer, split further at `;`, SHALL count as one location in the offer list. A row SHALL show at most the first two, each cut to 40 characters ending with `…` when longer, followed by `+N more` when there are more, and SHALL carry the full list, joined with `, `, in the cell's `title` attribute.

#### Scenario: Long location list shortened

- **GIVEN** an offer whose stored locations are `["Cyprus; Finland; Ireland; Malta", "Poland"]`
- **WHEN** a client requests `GET /`
- **THEN** its row shows `Cyprus`, `Finland` and `+3 more`, and the cell's `title` attribute holds `Cyprus; Finland; Ireland; Malta, Poland`

#### Scenario: Short location list kept

- **GIVEN** an offer whose stored locations are `["Remote - Europe"]`
- **WHEN** a client requests `GET /`
- **THEN** its row shows `Remote - Europe` with no `more` text

### Requirement: Short posting link in the offer list

The posting link in an offer list row SHALL have the ATS name as its text (`Ashby`, `Greenhouse`, `Lever`, `Workable`, otherwise `Posting`) instead of the URL.

#### Scenario: Posting link named after the ATS

- **GIVEN** an Ashby offer with URL `https://jobs.ashbyhq.com/n8n/123`
- **WHEN** a client requests `GET /`
- **THEN** its row links to that URL with the text `Ashby`, and the URL itself does not appear as text in the row

### Requirement: Hard filter on the offer detail

The offer page SHALL show the hard filter's verdict for the offer: passed or rejected, each reason with its rule, its outcome (`reject` or `unknown`) and its detail, and the date the verdict was computed (`YYYY-MM-DD`, UTC). An offer with no stored verdict SHALL be shown as not checked by the hard filter. Reason details are untrusted text and SHALL be escaped.

#### Scenario: Rejected offer

- **GIVEN** an offer rejected on 2026-12-03 with the reason rule `salary`, outcome `reject`, detail `60000 EUR/year below 70000`
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page says the hard filter rejected the offer on 2026-12-03 and lists `salary`, `reject` and `60000 EUR/year below 70000`

#### Scenario: Passed with no reasons

- **GIVEN** an offer with verdict `pass` and no reasons
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the page says the offer passed the hard filter, with its date and no reasons

#### Scenario: Offer never checked

- **GIVEN** an offer with no stored verdict
- **WHEN** a client requests `GET /offers/<its id>`
- **THEN** the answer is status 200 and the page says the offer was not checked by the hard filter

### Requirement: Stylesheet route and no inline styles

`GET /style.css` SHALL answer status 200 with `Content-Type: text/css; charset=utf-8`, the security headers of "Restrictive response headers" and a stylesheet that references no external resource (no `@import` and no `url(` pointing to another origin). It passes the `Host` check like every route and accepts only `GET`. Every HTML page SHALL link this stylesheet and SHALL contain no `<style` element and no `style` attribute, so the CSP never has to allow inline styles.

#### Scenario: Stylesheet served

- **WHEN** a client requests `GET /style.css`
- **THEN** the answer is status 200 with `Content-Type: text/css; charset=utf-8`, the CSP, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, and a body with no `@import` and no `http:` or `https:` URL

#### Scenario: Stylesheet with a foreign host

- **GIVEN** a dashboard on port 4321
- **WHEN** a client sends `GET /style.css` with `Host: evil.example:4321`
- **THEN** the answer is status 403 with the error code `forbidden_host`

#### Scenario: Stylesheet refuses POST

- **WHEN** a client sends `POST /style.css`
- **THEN** the answer is status 405 with `Allow: GET` and the error code `method_not_allowed`

#### Scenario: No inline styles

- **GIVEN** a database with offers, a scored and rejected offer among them, and a researched company
- **WHEN** a client requests `GET /?filtered=1&gone=1&disqualified=1`, an offer page and the company page
- **THEN** each page links `/style.css` and has no `<style` element and no `style=` attribute
