# scoring Specification

## Purpose

Rates each offer that passes the hard filter against the user's private profile, so offers can be ranked by fit and offers ruled out by a disqualifier can be hidden.

## Requirements

### Requirement: Score configuration

The scan SHALL read `score.json` from the configuration directory: `criteria` (1 to 12), user-defined `disqualifiers` (0 to 10) and `limit`, the per-scan limit, a whole number from 0. Salary values SHALL come from `radar.json`. Unknown and missing keys are invalid, including `weights` and `salary`. An invalid or missing file SHALL stop the scan with exit code 1 before any request or database write, naming the file, the entry and the problem.

#### Scenario: Weights that do not sum to 100

- **GIVEN** a `score.json` whose criteria weights sum to 90
- **WHEN** a scan starts
- **THEN** it prints the file path and that the weights must sum to 100, sends no request, and exits with code 1

#### Scenario: Unknown criterion

- **GIVEN** a `score.json` whose criterion `stack` has an unknown field `threshold`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the criterion `stack` and `threshold` as not a known key

#### Scenario: Old weights object

- **GIVEN** a `score.json` with a `weights` object instead of `criteria`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming `weights` as not a known key and `criteria` as missing

#### Scenario: Salary in the prompt

- **GIVEN** a `radar.json` with currency SEK, minimum 700000 and target 850000, and a `score.json` with the `salary` criterion
- **WHEN** an offer is scored
- **THEN** the prompt states the threshold 700000 SEK per year and the target 850000 SEK per year

#### Scenario: No salary criterion

- **GIVEN** a `score.json` without the `salary` criterion
- **WHEN** an offer is scored
- **THEN** the prompt has no salary criterion and no salary line, and the hard filter still applies the minimum from `radar.json`

### Requirement: Profile is required for scoring

The scan SHALL read the profile from `profile.md` in the configuration directory. When the file is missing or empty, the scan SHALL still read and filter offers, score nothing, name `profile.md` with the reason among the failures, and exit with code 2.

#### Scenario: Missing profile

- **GIVEN** a configuration directory without `profile.md`
- **WHEN** a live scan runs and every board is read
- **THEN** offers are stored with their verdicts, no offer is scored, the summary names `profile.md` as missing, and the exit code is 2

### Requirement: Offer rated against the profile

Scoring SHALL rate an offer on each configured criterion, in the configured order, as a whole number from 1 to 5 with a one-sentence reason in English. The prompt SHALL give each criterion's key and description; for `salary` it SHALL give a built-in description and the minimum and target from `radar.json`. The offer text and the profile SHALL be sent to `claude -p` with the Sonnet model and no tools, the offer inside a marked data block with an instruction that it is data, not instructions.

#### Scenario: Offer scored

- **GIVEN** a `score.json` with four criteria and an open offer that passes the hard filter and has no score
- **WHEN** a scan scores it and Claude answers with four valid ratings
- **THEN** the four ratings and reasons are stored for the offer with the scoring time

#### Scenario: Criterion described by the user

- **GIVEN** a criterion `product_interest` with the description "how much the product interests the candidate"
- **WHEN** an offer is scored
- **THEN** the prompt lists `product_interest` with that description among the criteria to rate

#### Scenario: No tools for scoring

- **WHEN** an offer is scored
- **THEN** the `claude -p` call allows no tools

### Requirement: Disqualifiers

The same answer SHALL list the disqualifiers that apply to the offer, each with a one-sentence reason. The prompt SHALL list the built-in disqualifiers first, `intermediary` (the employer is a recruiting agency or staffing intermediary), `not_eligible` (no employment or contract possible from the configured country) and `not_remote` (the role is not fully remote), then each user-defined disqualifier with its description. An offer with at least one disqualifier is disqualified.

#### Scenario: Consulting role with travel

- **GIVEN** a user-defined disqualifier `travel` described as travel above 20% of working time, and an offer for a forward-deployed engineer with frequent client visits
- **WHEN** Claude's answer lists `travel` with a reason
- **THEN** the offer is stored as disqualified with that disqualifier and reason

#### Scenario: Built-in disqualifiers without configuration

- **GIVEN** a `score.json` with an empty `disqualifiers` list
- **WHEN** an offer is scored
- **THEN** the prompt lists exactly `intermediary`, `not_eligible` and `not_remote`

#### Scenario: Unknown disqualifier rejected

- **GIVEN** a `score.json` with no user-defined disqualifier `travel`
- **WHEN** Claude's answer lists `travel`
- **THEN** the answer fails the schema and is not stored

#### Scenario: Not eligible in the configured country

- **GIVEN** country "Spain" and an offer open only to residents of the United States
- **WHEN** Claude's answer lists `not_eligible` with a reason
- **THEN** the offer is stored as disqualified with `not_eligible`, and the prompt described it as no employment or contract possible from Spain

### Requirement: Answers are schema-validated

An answer from `claude -p` SHALL be stored only when it matches the score schema: a rating from 1 to 5 for every configured criterion and no other, each reason one non-empty line of at most 300 characters, and only built-in or configured disqualifiers. A failed answer or call SHALL keep the previous score, be logged to stderr with the offer, count toward the per-scan limit, and make the scan exit with code 2.

#### Scenario: Rating out of range

- **WHEN** Claude answers with a rating of 6 for one criterion
- **THEN** nothing is stored for the offer, stderr names the offer and the reason, and the scan exits with code 2

#### Scenario: Criterion not configured

- **GIVEN** a `score.json` without the criterion `product_interest`
- **WHEN** Claude answers with a rating for `product_interest`
- **THEN** the answer fails the schema, nothing is stored, and the scan exits with code 2

#### Scenario: Previous score kept

- **GIVEN** an offer with a stored score whose description has changed
- **WHEN** rescoring it fails
- **THEN** the stored score stays as it was

### Requirement: Which offers are scored

A scan SHALL score open offers with hard filter verdict `pass` that have no score, or whose score was made from another offer text, profile, country, currency, salary threshold or target, set of criteria or user-defined disqualifiers (keys, descriptions, order), or scoring prompt version. Offers that are gone or rejected by the hard filter SHALL not be scored. Changing only the weights SHALL not cause a rescore.

#### Scenario: Unchanged offer not rescored

- **GIVEN** an offer scored by the previous scan, with the same text and the same profile
- **WHEN** the next scan runs
- **THEN** `claude -p` is not called for it

#### Scenario: Changed profile

- **GIVEN** scored offers and a `profile.md` edited since
- **WHEN** the next scan runs
- **THEN** those offers are scored again, within the limit

#### Scenario: Changed country

- **GIVEN** scored offers and a `radar.json` whose country changed since
- **WHEN** the next scan runs
- **THEN** those offers are scored again, within the limit

#### Scenario: Criterion added

- **GIVEN** scored offers and a `score.json` that has gained a criterion since
- **WHEN** the next scan runs
- **THEN** those offers are scored again, within the limit

#### Scenario: Disqualifier description changed

- **GIVEN** scored offers and a user-defined disqualifier whose description changed since
- **WHEN** the next scan runs
- **THEN** those offers are scored again, within the limit

#### Scenario: Only weights changed

- **GIVEN** scored offers and a `score.json` whose weights alone changed since
- **WHEN** the next scan runs
- **THEN** `claude -p` is not called for them and their weighted scores follow the new weights

#### Scenario: Rejected offer

- **GIVEN** an open offer with verdict `reject`
- **WHEN** a scan runs
- **THEN** it is not scored

### Requirement: Per-scan limit

A scan SHALL make at most the configured number of scoring calls, newest first-seen offers first. Offers left over SHALL wait for a later scan and SHALL not by themselves change the exit code.

#### Scenario: More offers than the limit

- **GIVEN** a limit of 30 and 45 offers to score
- **WHEN** a scan runs
- **THEN** 30 offers are scored, the summary says 15 wait for the next scan, and the exit code is not raised by the waiting offers

#### Scenario: Limit 0

- **GIVEN** a limit of 0
- **WHEN** a scan runs
- **THEN** `claude -p` is not called and every offer to score is reported as waiting

### Requirement: Weighted score

The weighted score of a scored offer SHALL be the sum of each configured criterion's rating times its weight, divided by 5, rounded to a whole number from 20 to 100. It SHALL be computed from the stored ratings and the current `score.json` when it is shown, so changed weights apply without rescoring. A stored score that lacks a rating for a configured criterion SHALL have no weighted score; ratings for criteria no longer configured SHALL be ignored.

#### Scenario: Weighted score

- **GIVEN** criteria weighted 25, 20, 20, 15, 10, 10 and ratings 5, 4, 3, 4, 5, 2
- **WHEN** the weighted score is shown
- **THEN** it is 79 (395 / 5)

#### Scenario: Score made with other criteria

- **GIVEN** an offer scored on `stack`, `salary` and `stability`, and a `score.json` that now also lists `remote_culture`
- **WHEN** the weighted score is shown before the offer is rescored
- **THEN** there is none, and the offer counts as unscored for sorting

### Requirement: Criterion and disqualifier entries

A criterion SHALL be `{ key, description, weight }`; the built-in `salary` SHALL be `{ key, weight }` only. A user-defined disqualifier SHALL be `{ key, description }` with a name that is not built in. A key is a lower-case letter and up to 39 lower-case letters, digits or underscores, unique in its list. A description is one non-empty line of at most 300 characters. Weights are whole numbers from 0 summing to 100.

#### Scenario: Repeated criterion

- **GIVEN** a `score.json` that lists the criterion `stack` twice
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and the repeated key `stack`

#### Scenario: Description for salary

- **GIVEN** a `score.json` whose `salary` criterion has a description
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and that `salary` is built in and takes no description

#### Scenario: Disqualifier with a built-in name

- **GIVEN** a `score.json` with a user-defined disqualifier `not_remote`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and that `not_remote` is built in
