# configuration Specification

## Purpose

Where the user's configuration lives, what the shared radar configuration holds, and what the repository ships so a new user can start from neutral values, how to check it with `npm run config:check`, and how `/radar-setup` writes it by interview.

## Requirements

### Requirement: Configuration directory

`scan`, `research` and `dashboard` SHALL read every configuration file from one directory: `$JOB_SNIFFER_CONFIG_DIR` when set and not empty (a relative path counts from the working directory), and `config/` in the working directory otherwise. With `--fixtures`, `scan` and `research` SHALL read `test/fixtures/` instead and ignore `$JOB_SNIFFER_CONFIG_DIR`.

#### Scenario: Default directory

- **GIVEN** no `JOB_SNIFFER_CONFIG_DIR` and a valid configuration in `config/` of the working directory
- **WHEN** the user runs `npm run scan`
- **THEN** the scan reads `radar.json`, `filter.json`, `score.json`, `research.json`, `discovery.json`, `watchlist.json` and `profile.md` from `config/`

#### Scenario: Directory from the environment

- **GIVEN** `JOB_SNIFFER_CONFIG_DIR=test/fixtures` and no `config/` directory
- **WHEN** the user runs `npm run dashboard`
- **THEN** the dashboard reads its configuration from `test/fixtures/` and starts

#### Scenario: Fixture run ignores the environment

- **GIVEN** `JOB_SNIFFER_CONFIG_DIR` pointing at a directory with another country
- **WHEN** `npm run scan:fixtures` runs
- **THEN** verdicts, prompts and discovery follow the configuration in `test/fixtures/`

### Requirement: Missing configuration

When the configuration directory does not exist, `scan`, `research` and `dashboard` SHALL stop with exit code 1 before any request, database write or `claude -p` call, and print the directory they looked for and that `config.example/` can be copied to it or `/radar-setup` run in Claude Code. A missing single file SHALL stop them the same way, naming the file.

#### Scenario: No configuration yet

- **GIVEN** a fresh clone with no `config/` directory and no `JOB_SNIFFER_CONFIG_DIR`
- **WHEN** the user runs `npm run scan`
- **THEN** stderr names the missing `config/` directory and says to copy `config.example/` to it or run `/radar-setup`, no request is sent, and the exit code is 1

#### Scenario: One file missing

- **GIVEN** a `config/` directory without `radar.json`
- **WHEN** the user runs `npm run dashboard`
- **THEN** stderr names `config/radar.json` as missing, the dashboard does not listen, and the exit code is 1

### Requirement: Radar configuration

The system SHALL read `radar.json` from the configuration directory: the country as an ISO 3166-1 alpha-2 `code` in capitals and an English `name`, the `currency` as EUR or a currency on the ECB reference list, and `salary` with `minPerYear` and `targetPerYear`. Unknown and missing keys are invalid. An invalid file SHALL stop `scan`, `research` and `dashboard` with exit code 1 before any request, naming the file, the key and the reason.

#### Scenario: Valid radar configuration

- **GIVEN** a `radar.json` with country `ES` "Spain", currency `EUR`, minimum 70000 and target 85000
- **WHEN** a scan starts
- **THEN** the scan runs for Spain with those salary values

#### Scenario: Lowercase country code

- **GIVEN** a `radar.json` with country code `es`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and that `country.code` must be two capital letters

#### Scenario: Currency without a rate

- **GIVEN** a `radar.json` with currency `ARS`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and that the currency must be EUR or on the ECB reference list

### Requirement: Salary values

The salary minimum and target in `radar.json` SHALL be positive amounts per year in the configured currency, with the target not below the minimum. They are the only salary values in the configuration.

#### Scenario: Target below the minimum

- **GIVEN** a `radar.json` with minimum 80000 and target 70000
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming `salary.targetPerYear` and that it must not be below the minimum

### Requirement: Example configuration

The repository SHALL ship a `config.example/` directory with `radar.json`, `profile.md`, `filter.json`, `score.json`, `research.json`, `discovery.json` and `watchlist.json` that holds neutral, fictional values and passes every validation. Copying it to `config/` SHALL give a configuration that `scan`, `research` and `dashboard` accept.

#### Scenario: Example configuration is valid

- **GIVEN** a copy of `config.example/` as the configuration directory
- **WHEN** each configuration file is loaded
- **THEN** none is reported invalid

### Requirement: Research configuration

`scan`, `research` and `dashboard` SHALL read `research.json` from the configuration directory: a list of 0 to 6 extra dossier sections `{ key, heading, description }`. A key follows the criterion key rule and is unique and not a fixed section key; a heading is one non-empty line of at most 80 characters, a description one of at most 400. A missing or invalid file SHALL stop the command with exit code 1 before any request, naming the file, the entry and the problem.

#### Scenario: Fixed key reused

- **GIVEN** a `research.json` with an extra section `hiring_country`
- **WHEN** a scan starts
- **THEN** it exits with code 1 naming the file and that `hiring_country` is a fixed section

#### Scenario: Missing research configuration

- **GIVEN** a configuration directory without `research.json`
- **WHEN** the user runs `npm run dashboard`
- **THEN** stderr names `research.json` as missing, the dashboard does not listen, and the exit code is 1

### Requirement: Example scoring and research configuration

`config.example/` SHALL ship a `score.json` with neutral criteria, the `salary` criterion and a user-defined `travel` disqualifier, and a `research.json` with one neutral extra section. Neither SHALL hold a career-path criterion or a value from a real person's configuration.

#### Scenario: Example has the travel limit as a disqualifier

- **GIVEN** a copy of `config.example/` as the configuration directory
- **WHEN** an offer is scored
- **THEN** the prompt lists `travel` after the built-in disqualifiers, with the description from `config.example/score.json`

#### Scenario: Example research configuration is valid

- **GIVEN** a copy of `config.example/` as the configuration directory
- **WHEN** `research.json` is loaded
- **THEN** it is valid and has one extra section

### Requirement: Configuration check

`npm run config:check` SHALL load every configuration file (`radar.json`, `profile.md`, `filter.json`, `score.json`, `research.json`, `discovery.json`, `watchlist.json`) from the configuration directory with the validation the commands use; `profile.md` must exist and not be empty. It SHALL print the absolute directory, then `ok <file>` or `<file>: <problem>` per file, and exit 0 when all are valid and 1 otherwise. It SHALL send no request, open no database and never call `claude -p`.

#### Scenario: Valid configuration

- **GIVEN** a copy of `config.example/` as the configuration directory
- **WHEN** the user runs `npm run config:check`
- **THEN** it prints the directory and `ok` for each of the seven files, and the exit code is 0

#### Scenario: Two files with problems

- **GIVEN** a configuration directory whose `score.json` weights sum to 90 and whose `profile.md` is empty
- **WHEN** the user runs `npm run config:check`
- **THEN** it prints `ok` for the five other files, one line naming `score.json` and that the weights must sum to 100, one line naming `profile.md` as empty, and the exit code is 1

#### Scenario: No configuration directory

- **GIVEN** no `config/` directory and no `JOB_SNIFFER_CONFIG_DIR`
- **WHEN** the user runs `npm run config:check`
- **THEN** it names the missing directory and says to copy `config.example/` or run `/radar-setup`, and the exit code is 1

#### Scenario: Directory from the environment

- **GIVEN** `JOB_SNIFFER_CONFIG_DIR=test/fixtures`
- **WHEN** the user runs `npm run config:check`
- **THEN** it checks the files in `test/fixtures/`, prints `ok` for each, and the exit code is 0

### Requirement: Setup interview

The Claude Code command `/radar-setup` SHALL interview the user in the language they write in, covering in this order: country and currency; experience, stack and goals; roles and title keywords; excluded technologies; levels; salary minimum and target; criteria and weights; disqualifiers; extra dossier sections; discovery sources; starting watchlist. For each topic it SHALL propose the `config.example/` value, or the current one when the file exists, and ask what to change.

#### Scenario: New user in Polish

- **GIVEN** a fresh clone with no `config/` directory
- **WHEN** the user runs `/radar-setup` and answers in Polish
- **THEN** the questions are in Polish, the first topic is country and currency with Germany and EUR proposed from `config.example/radar.json`, and the last topic is the starting watchlist

#### Scenario: Existing configuration

- **GIVEN** a configuration directory whose `radar.json` names Spain
- **WHEN** the user runs `/radar-setup`
- **THEN** the country topic proposes Spain, not the example value

### Requirement: Setup interview writes only the configuration

`/radar-setup` SHALL write only the seven configuration files, and only inside the configuration directory that `npm run config:check` reports. It SHALL show each file before writing it and write only after the user agrees. It SHALL not ask for or write the user's name, contact details or current employer. It SHALL not run a scan, research or `claude -p`, and SHALL not read the web.

#### Scenario: Files shown before writing

- **GIVEN** an interview that has covered every topic
- **WHEN** the user has not yet agreed to the summary
- **THEN** no file in the configuration directory has been written or changed

#### Scenario: Nothing outside the configuration directory

- **GIVEN** a finished interview
- **WHEN** the user runs `git status`
- **THEN** no tracked file has changed and no new file exists outside the git-ignored configuration directory

### Requirement: Setup interview ends with a valid configuration

After writing, `/radar-setup` SHALL run `npm run config:check`. When it reports a problem, the interview SHALL explain it in the user's language, propose a fix, write it after the user agrees, and run the check again. It SHALL end by telling the user the next commands: `npm run scan`, then `npm run dashboard`.

#### Scenario: Weights corrected

- **GIVEN** an interview whose written `score.json` has weights summing to 95
- **WHEN** `npm run config:check` reports it
- **THEN** the interview explains that the weights must sum to 100, proposes new weights, writes them after the user agrees, and runs the check again until it exits with code 0
