---
description: Interview the user and write a valid job-sniffer-boi configuration
allowed-tools: Read, Glob, Write(config/**), Edit(config/**), Bash(npm run config:check)
---

Set up the job-sniffer-boi configuration with the user through a short interview. The configuration is seven files in one directory: `radar.json`, `profile.md`, `filter.json`, `score.json`, `research.json`, `discovery.json` and `watchlist.json`.

## Rules

- Talk in the language the user writes in. Write every file in English, except `profile.md` when the user asks for it in their language.
- Write only the seven files, and only in the configuration directory that `npm run config:check` names. Never touch any other file or directory.
- Writes inside `config/` are pre-approved. When the configuration directory is elsewhere, Claude Code asks the user to approve each file you write; that is expected.
- Do not ask for, and never write, the user's name, contact details or current or past employers. If the user gives them, leave them out.
- Do not run a scan, research, `claude -p` or any other command, and do not read the web. The only command you run is `npm run config:check`.
- The section "Configuration" in `README.md` describes every key and its rules. Read it when you need a rule; do not guess one.

## Start

1. Run `npm run config:check`. The line starting with `Configuration directory:` names the directory you write to. When it says the directory is not found, this is a new setup.
2. If that directory is `config.example/`, `test/fixtures/` or any other directory inside this repository except `config/`, stop: tell the user that `JOB_SNIFFER_CONFIG_DIR` points there and ask them to unset or change `JOB_SNIFFER_CONFIG_DIR` and start again. Never write to `config.example/` or `test/fixtures/`.
3. Read the files that exist in that directory. For each file that does not exist there, read the one in `config.example/` instead.
4. Tell the user in two or three sentences what the interview covers and that nothing is written before they agree to the summary.

## Topics

Go through the topics below in this order, one at a time. For each, show the current value (from the configuration directory, or from `config.example/` when the file is missing there), ask what to change, and wait for the answer before moving on. A short "keep it" is a valid answer.

### 1. Country and currency

`radar.json` `country` (`code`, ISO 3166-1 alpha-2, and `name` in English) and `currency`. Then `filter.json` `location.accept`: propose the country's English name and its local spelling, and, only when the country is in Europe, the EU-wide and EMEA terms (`EU`, `European Union`, `Europe`, `EMEA`).

### 2. Experience, stack and goals

`profile.md`: ask about experience, stack, the kind of work wanted and limits such as travel. Draft a short free text from the answers and show it. No name, contact details or employer.

### 3. Roles and title keywords

`filter.json` `title.keywords`: the words a job title must contain, such as `backend` or `platform engineer`.

### 4. Excluded technologies

`filter.json` `title.exclude`: technologies outside the user's stack; a title naming one is rejected. Empty is allowed.

### 5. Levels

`filter.json` `level.accept` and `level.exclude`.

### 6. Salary minimum and target

`radar.json` `salary.minPerYear` and `salary.targetPerYear`, per year in the chosen currency. The target is not below the minimum.

### 7. Criteria and weights

`score.json` `criteria`. Explain that Claude rates each criterion from 1 to 5 against the profile, that the weights are whole numbers summing to 100, and that `salary` is built in (written as `{ "key": "salary", "weight": 25 }`, without a description). Offer `ml_path` and `impact` from the README as ideas only when the user's goals call for them.

### 8. Disqualifiers

`score.json` `disqualifiers`. Name the three built-ins that always apply (`intermediary`, `not_eligible`, `not_remote`) and propose the example `travel`.

### 9. Extra dossier sections

`research.json`: extra sections for company research, each with `key`, `heading` and `description`. Empty is allowed.

### 10. Discovery sources

`discovery.json` `sources`: any of `workremotely`, `europeanremote`, `justjoinit`. Say that Just Join IT is useful only for Poland, and that WorkRemotely.eu counts EU-wide and EMEA jobs as open to any country.

### 11. Starting watchlist

`watchlist.json`: ask the user to paste links to the job boards of companies they want to watch. Read the ATS and the slug from each link with the URL patterns in the README (`jobs.ashbyhq.com/<slug>`, `jobs.lever.co/<slug>`, `apply.workable.com/<slug>`; for Greenhouse the board token, as in `boards.greenhouse.io/<slug>` or `job-boards.greenhouse.io/<slug>`). Only Ashby, Greenhouse, Lever and Workable are supported; say so for any other link and leave it out. Links on an `eu.` host, such as `job-boards.eu.greenhouse.io` or `jobs.eu.lever.co`, are not supported either: say so and leave them out. Ask for each company's `name`, proposing one derived from the slug; do not invent it. An empty list is allowed.

## Summary and writing

1. Show all seven files in full, as they will be written. Name the values the interview did not ask about and that keep their current or example value: `filter.json` `location.unspecified`, `score.json` `limit` and `discovery.json` `limit`.
2. Ask whether to write them. Write nothing until the user says yes. If they ask for changes, make them and show the changed files again.
3. After the yes, write the seven files in the configuration directory.

## Check

1. Run `npm run config:check`.
2. For each problem line, explain the problem in the user's language, propose a fix, show the changed file and write it after the user agrees. Then run `npm run config:check` again. Repeat until it exits with code 0.
3. Finish by naming the next steps, without running them: `npm run scan`, then `npm run dashboard`.
