# filtering Specification

## Purpose

Applies the hard filter to every open offer: mechanical rules on remote work, location, role, level and salary that decide whether an offer is worth the user's attention, without any `claude -p` call.

## Requirements

### Requirement: Filter configuration

The system SHALL read the hard filter's values from `filter.json` in the configuration directory: accepted locations, location texts that name no place, title keywords, and accepted and excluded levels. The minimum salary SHALL come from `radar.json`. The file SHALL be validated before any request; unknown keys are invalid, including a `salary` key.

#### Scenario: Valid configuration

- **GIVEN** a `radar.json` with a minimum salary of 70000 EUR per year and a valid `filter.json`
- **WHEN** the user runs `npm run scan`
- **THEN** the scan uses that value for the salary rule

#### Scenario: Invalid configuration

- **GIVEN** a `filter.json` that is not valid JSON, misses a key, has an unknown key, or has an empty keyword list where one is required
- **WHEN** the user runs a scan
- **THEN** the scan stops before any request, prints the file and the invalid key with the reason, and exits with code 1

#### Scenario: Salary left in the filter configuration

- **GIVEN** a `filter.json` that still has a `salary` key
- **WHEN** the user runs a scan
- **THEN** the scan exits with code 1 naming `salary` as not a known key in `filter.json`

### Requirement: Verdict stored for every open offer

For every offer of a company whose board was read in a scan, the system SHALL store a verdict, `pass` or `reject`, the time it was computed, and the reasons: one entry per rule that rejected the offer or that passed it only because the offer did not give the information (outcome `unknown`). An offer is rejected when at least one rule rejects it. Offers are stored whatever their verdict.

#### Scenario: Rejected offer is kept

- **GIVEN** a board with an offer whose workplace type is hybrid
- **WHEN** a scan reads that board
- **THEN** the offer is stored with verdict `reject` and a reason naming the remote rule

#### Scenario: Pass with missing information

- **GIVEN** a fully remote offer located in "Europe" titled "Backend Engineer" with no salary
- **WHEN** a scan reads its board
- **THEN** the offer is stored with verdict `pass` and reasons with outcome `unknown` for the level rule and the salary rule

#### Scenario: Pass with nothing missing

- **GIVEN** a fully remote offer located in "Poland" titled "Senior Backend Engineer" with a range "€90K – €120K"
- **WHEN** a scan reads its board
- **THEN** the offer is stored with verdict `pass` and no reasons

### Requirement: Verdicts follow the current configuration

On every scan the system SHALL recompute the verdict of every offer on each board read successfully, using the current `filter.json`, including offers stored by earlier scans. The verdicts of a company whose board could not be read SHALL stay unchanged.

#### Scenario: Threshold changed

- **GIVEN** an offer stored with verdict `reject` because its salary upper bound of 65 000 EUR a year is below 70 000
- **WHEN** the minimum in `filter.json` is lowered to 60000 and a new scan reads the board again
- **THEN** the offer's stored verdict is `pass`

#### Scenario: Failed company keeps its verdicts

- **GIVEN** a company with stored verdicts whose board now answers with HTTP 500
- **WHEN** a scan runs with a changed `filter.json`
- **THEN** that company's stored verdicts are unchanged

### Requirement: Fully remote rule

The hard filter SHALL reject an offer whose workplace type is hybrid or on-site, or that the ATS marks as not remote when no workplace type is given. An offer marked remote passes. An offer with neither signal passes with outcome `unknown`.

#### Scenario: On-site offer

- **GIVEN** an offer with workplace type "OnSite"
- **WHEN** the filter runs
- **THEN** the remote rule rejects it

#### Scenario: Remote offer

- **GIVEN** an offer with workplace type "Remote"
- **WHEN** the filter runs
- **THEN** the remote rule passes it

#### Scenario: No remote information

- **GIVEN** an offer with no workplace type and no remote flag
- **WHEN** the filter runs
- **THEN** the remote rule passes it with outcome `unknown`

### Requirement: Location rule

The hard filter SHALL pass an offer when one of its locations contains an accepted location term as a whole word, case-insensitively (the example configuration accepts its country, EU-wide and EMEA). When the offer has no locations, or every location only names no place (such as "Remote"), the rule passes with outcome `unknown`. Otherwise it rejects, naming the locations.

#### Scenario: Location in the accepted list

- **GIVEN** an offer with locations "Germany" and "Remote - EMEA"
- **WHEN** the filter runs
- **THEN** the location rule passes it

#### Scenario: Locations outside the accepted list

- **GIVEN** an offer with locations "Germany", "Bosnia" and "Romania"
- **WHEN** the filter runs
- **THEN** the location rule rejects it with a reason listing the three locations

#### Scenario: Location names no place

- **GIVEN** an offer whose only location is "Remote"
- **WHEN** the filter runs
- **THEN** the location rule passes it with outcome `unknown`

### Requirement: Title rule

The hard filter SHALL pass an offer whose title contains one of the configured role keywords as whole words, case-insensitively (for example backend, software engineer and their spelling variants), and SHALL reject it otherwise.

#### Scenario: Keyword in the title

- **GIVEN** an offer titled "Senior Software Engineer, Payments"
- **WHEN** the filter runs
- **THEN** the title rule passes it

#### Scenario: No keyword in the title

- **GIVEN** an offer titled "Security Engineer, Platform"
- **WHEN** the filter runs
- **THEN** the title rule rejects it

### Requirement: Level rule

The hard filter SHALL reject an offer whose title contains an excluded level term as a whole word (default: junior, intern, manager), SHALL pass it when the title contains an accepted level term (default: senior, staff, lead), and SHALL pass it with outcome `unknown` when it contains neither. An excluded term wins over an accepted one.

#### Scenario: Excluded level

- **GIVEN** an offer titled "Senior Engineering Manager, Backend"
- **WHEN** the filter runs
- **THEN** the level rule rejects it

#### Scenario: Accepted level

- **GIVEN** an offer titled "Staff Frontend Engineer"
- **WHEN** the filter runs
- **THEN** the level rule passes it

#### Scenario: No level in the title

- **GIVEN** an offer titled "Backend Engineer"
- **WHEN** the filter runs
- **THEN** the level rule passes it with outcome `unknown`

### Requirement: Salary rule

The hard filter SHALL read the upper bound of the offer's salary range from its compensation summary, convert it to the configured currency per year using the ECB reference rates, and reject the offer when it is below the configured minimum. A missing or unreadable summary, or a currency without a rate, passes with outcome `unknown`. An offer in the configured currency needs no rate.

#### Scenario: Upper bound above the minimum

- **GIVEN** an offer with the compensation summary "€127.5K – €201.6K • Offers Equity • Multiple Ranges", currency EUR and a minimum of 70000
- **WHEN** the filter runs
- **THEN** the salary rule passes it

#### Scenario: Upper bound below the minimum

- **GIVEN** an offer with the compensation summary "€50K – €65K", currency EUR and a minimum of 70000
- **WHEN** the filter runs
- **THEN** the salary rule rejects it with a reason giving 65 000 EUR a year and the minimum

#### Scenario: Other currency

- **GIVEN** an offer with the compensation summary "$70K – $87.5K", currency EUR and an ECB rate of 1.25 USD per EUR
- **WHEN** the filter runs
- **THEN** the upper bound counts as 70 000 EUR a year and the salary rule passes it

#### Scenario: Configured currency other than EUR

- **GIVEN** currency SEK with a minimum of 700000, ECB rates of 11 SEK and 1.25 USD per EUR, and an offer with the compensation summary "$60K – $75K"
- **WHEN** the filter runs
- **THEN** the upper bound counts as 660 000 SEK a year and the salary rule rejects it with a reason giving 660000 SEK a year and the minimum

#### Scenario: Configured currency without rates

- **GIVEN** currency SEK, a failed ECB request, and offers with the compensation summaries "SEK 800 000" and "€90K"
- **WHEN** the filter runs
- **THEN** the first passes the salary rule and the second passes it with outcome `unknown`

#### Scenario: Hourly or monthly range

- **GIVEN** an offer with the compensation summary "€30 – €32 per hour" and currency EUR
- **WHEN** the filter runs
- **THEN** the upper bound counts as 32 EUR times 2080 hours, 66 560 EUR a year, and the salary rule rejects it

#### Scenario: Unreadable compensation

- **GIVEN** an offer with the compensation summary "Competitive"
- **WHEN** the filter runs
- **THEN** the salary rule passes it with outcome `unknown`

### Requirement: ECB reference rates

The system SHALL fetch the ECB euro reference rates once per scan, before reading any company board, following the polite fetching rules. When they cannot be read (HTTP error, network error, timeout or unexpected response), the scan SHALL continue, the salary rule SHALL treat every non-EUR salary as `unknown`, and the scan SHALL exit with code 2 and name the ECB rates and the reason in the summary.

#### Scenario: Rates read

- **GIVEN** a watchlist with two companies
- **WHEN** a scan runs
- **THEN** exactly one request goes to the ECB rates before the two board requests

#### Scenario: Rates unavailable

- **GIVEN** the ECB rates answer with HTTP 503 and every board is read successfully
- **WHEN** a scan runs
- **THEN** offers with a non-EUR salary get outcome `unknown` from the salary rule, offers with a EUR salary are checked as usual, the summary names the ECB rates with "HTTP 503", and the scan exits with code 2
