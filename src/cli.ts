import fs from "node:fs";
import path from "node:path";
import { createFixtureRunClaude, runClaude, type RunClaude } from "./claude.ts";
import { openDb, openExistingDb } from "./db.ts";
import { startDashboard } from "./dashboard/server.ts";
import { createFetchText, createFixtureFetchText, type FetchText } from "./fetch.ts";
import { loadDiscoveryConfig } from "./discovery.ts";
import { loadFilterConfig } from "./filter.ts";
import { printable } from "./printable.ts";
import { loadRadarConfig } from "./radar.ts";
import { runResearch, type ResearchOutcome } from "./research.ts";
import { runScan, type ScanResult } from "./scan.ts";
import { loadScoreConfig } from "./score.ts";
import { loadResearchConfig, sectionsFor } from "./sections.ts";
import { loadWatchlist } from "./watchlist.ts";

const COMMANDS = ["scan", "research", "dashboard", "config-check"] as const;
type Command = (typeof COMMANDS)[number];

const FIXTURES_DIR = path.join(import.meta.dirname, "..", "test", "fixtures");

interface CliContext {
  /** Base for `config/`, `data/` and a relative `$JOB_SNIFFER_CONFIG_DIR` or `$JOB_SNIFFER_DATA_DIR`. */
  cwd: string;
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Replaces the live or fixture `fetchText` (tests only). */
  fetchText?: FetchText;
  /** Replaces the live or fixture `runClaude` (tests only). */
  runClaude?: RunClaude;
  /**
   * Stops a running `dashboard` (the `import.meta.main` block wires SIGINT and SIGTERM to it). The
   * dashboard serves until this aborts; without a signal it stops at once and returns 0.
   */
  signal?: AbortSignal;
}

export function parseCommand(args: readonly string[]): Command | undefined {
  const [first] = args;
  return COMMANDS.find((command) => command === first);
}

/** Runs one CLI invocation and returns its exit code. */
export async function runCli(args: readonly string[], context: CliContext): Promise<number> {
  const command = parseCommand(args);
  if (!command) {
    context.stderr(`Usage: node src/cli.ts <${COMMANDS.join("|")}> [options]\n`);
    return 1;
  }
  if (command === "dashboard") {
    if (args.length > 1) {
      context.stderr("Usage: node src/cli.ts dashboard\n");
      return 1;
    }
    return dashboard(context);
  }
  if (command === "research") return research(args.slice(1), context);
  if (command === "config-check") {
    if (args.length > 1) {
      context.stderr("Usage: node src/cli.ts config-check\n");
      return 1;
    }
    return configCheck(context);
  }
  const options = args.slice(1);
  if (options.some((option) => option !== "--fixtures")) {
    context.stderr("Usage: node src/cli.ts scan [--fixtures]\n");
    return 1;
  }
  return scan(options.includes("--fixtures"), context);
}

/**
 * `test/fixtures/` for a fixture run, whatever the environment says; otherwise
 * `$JOB_SNIFFER_CONFIG_DIR`, else `config/`, relative to the cwd.
 */
function resolveConfigDir(context: CliContext, fixtures: boolean): string {
  if (fixtures) return FIXTURES_DIR;
  // An empty value counts as unset, so `JOB_SNIFFER_CONFIG_DIR=` never means the cwd.
  const configured = context.env.JOB_SNIFFER_CONFIG_DIR;
  return path.resolve(
    context.cwd,
    configured !== undefined && configured !== "" ? configured : "config",
  );
}

/** Throws, naming the directory and `config.example/`, when `configDir` is not a directory. */
function checkConfigDir(configDir: string): void {
  if (fs.statSync(configDir, { throwIfNoEntry: false })?.isDirectory() === true) return;
  throw new Error(
    `Configuration directory ${configDir} not found. Copy config.example/ to it and edit the copy, run /radar-setup in Claude Code, or set JOB_SNIFFER_CONFIG_DIR.`,
  );
}

/** `$JOB_SNIFFER_DATA_DIR`, else `data/fixtures/` for a fixture scan and `data/` otherwise. */
function resolveDataDir(context: CliContext, fixtures: boolean): string {
  // An empty value counts as unset, so `JOB_SNIFFER_DATA_DIR=` never means the cwd.
  const configured = context.env.JOB_SNIFFER_DATA_DIR;
  return path.resolve(
    context.cwd,
    configured !== undefined && configured !== ""
      ? configured
      : fixtures
        ? path.join("data", "fixtures")
        : "data",
  );
}

/** `$PORT`: unset or empty is 4321, otherwise digits up to 65535; `0` lets the system choose. */
export function parsePort(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return 4321;
  if (!/^[0-9]+$/.test(value)) return undefined;
  const port = Number(value);
  return port <= 65_535 ? port : undefined;
}

/**
 * Serves the dashboard until `context.signal` aborts, then resolves 0. Opens and migrates
 * `jobs.db` but never creates it: a missing database is an error with a hint.
 */
async function dashboard(context: CliContext): Promise<number> {
  const port = parsePort(context.env.PORT);
  if (port === undefined) {
    context.stderr(
      `Invalid PORT "${context.env.PORT ?? ""}": use a whole number from 0 to 65535.\n`,
    );
    return 1;
  }
  let scoreConfig;
  let sections;
  try {
    const configDir = resolveConfigDir(context, false);
    checkConfigDir(configDir);
    const radar = loadRadarConfig(path.join(configDir, "radar.json"));
    scoreConfig = loadScoreConfig(path.join(configDir, "score.json"));
    const extras = loadResearchConfig(path.join(configDir, "research.json"));
    sections = sectionsFor(radar.country, extras);
  } catch (error) {
    context.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const dataDir = resolveDataDir(context, false);
  let db;
  try {
    db = openExistingDb(dataDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    context.stderr(
      `${reason}\nRun \`npm run scan\` (or \`npm run scan:fixtures\` with JOB_SNIFFER_DATA_DIR) first.\n`,
    );
    return 1;
  }
  try {
    const server = await startDashboard({
      db,
      port,
      scoreConfig,
      sections,
      stderr: context.stderr,
      now: () => new Date().toISOString(),
    });
    context.stdout(
      `Dashboard: ${server.url}\nData: ${path.join(dataDir, "jobs.db")}\nPress Ctrl+C to stop.\n`,
    );
    const { signal } = context;
    if (signal && !signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
    }
    await server.close();
    return 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      context.stderr(`Port ${String(port)} is in use.\n`);
    } else {
      context.stderr(
        `Dashboard failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    return 1;
  } finally {
    db.close();
  }
}

/**
 * Live: the configuration directory and `$JOB_SNIFFER_DATA_DIR` or `data/`. With `fixtures`: the
 * fixture configuration and recordings, and `$JOB_SNIFFER_DATA_DIR` or `data/fixtures/`, never
 * `data/` itself. The radar config, the watchlist, the filter, score, research and discovery
 * configs and the database are checked before the first request. A missing or empty `profile.md`
 * is not fatal: the scan runs and scores nothing.
 */
async function scan(fixtures: boolean, context: CliContext): Promise<number> {
  const configDir = resolveConfigDir(context, fixtures);
  const dataDir = resolveDataDir(context, fixtures);
  let db;
  try {
    checkConfigDir(configDir);
    const radar = loadRadarConfig(path.join(configDir, "radar.json"));
    const watchlist = loadWatchlist(path.join(configDir, "watchlist.json"));
    const filter = loadFilterConfig(path.join(configDir, "filter.json"));
    const scoreConfig = loadScoreConfig(path.join(configDir, "score.json"));
    const extras = loadResearchConfig(path.join(configDir, "research.json"));
    const discoveryConfig = loadDiscoveryConfig(path.join(configDir, "discovery.json"));
    const profile = readProfile(path.join(configDir, "profile.md"));
    db = openDb(dataDir);
    const fetchText =
      context.fetchText ??
      (fixtures
        ? createFixtureFetchText(FIXTURES_DIR)
        : createFetchText({ delayMs: 1000, timeoutMs: 30_000 }));
    const result = await runScan({
      watchlist,
      fetchText,
      db,
      filter,
      radar,
      now: () => new Date().toISOString(),
      fixtures,
      runClaude:
        context.runClaude ??
        (fixtures ? createFixtureRunClaude(path.join(FIXTURES_DIR, "claude")) : runClaude),
      scoreConfig,
      extras,
      profile,
      stderr: context.stderr,
      discoveryConfig,
    });
    context.stdout(formatSummary(result, radar.country.name));
    return result.exitCode;
  } catch (error) {
    context.stderr(`Scan failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    db?.close();
  }
}

const RESEARCH_USAGE = "Usage: node src/cli.ts research [--limit N] [--new-only] [--fixtures]\n";
const MAX_RESEARCH_LIMIT = 20;

/** `--limit N` (0 to 20, default 5), `--new-only` and `--fixtures`; a string is the error to print. */
function parseResearchOptions(
  options: readonly string[],
): { limit: number; newOnly: boolean; fixtures: boolean } | string {
  let limit: number | undefined;
  let newOnly = false;
  let fixtures = false;
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (option === "--fixtures" && !fixtures) {
      fixtures = true;
    } else if (option === "--new-only" && !newOnly) {
      newOnly = true;
    } else if (option === "--limit" && limit === undefined) {
      const value = options[++i] ?? "";
      if (!/^[0-9]{1,2}$/.test(value) || Number(value) > MAX_RESEARCH_LIMIT) {
        return `--limit must be a whole number from 0 to ${String(MAX_RESEARCH_LIMIT)}.\n`;
      }
      limit = Number(value);
    } else {
      return RESEARCH_USAGE;
    }
  }
  return { limit: limit ?? 5, newOnly, fixtures };
}

/**
 * Researches queued companies. Live: `radar.json`, `score.json`, `research.json` and `profile.md`
 * from the configuration directory and `$JOB_SNIFFER_DATA_DIR` or `data/`. With `--fixtures`: the fixture
 * configs and recordings and `$JOB_SNIFFER_DATA_DIR` or `data/fixtures/`. Options, the configuration,
 * `profile.md` (missing or blank is an error here) and the database are checked before the first
 * call.
 */
async function research(args: readonly string[], context: CliContext): Promise<number> {
  const options = parseResearchOptions(args);
  if (typeof options === "string") {
    context.stderr(options);
    return 1;
  }
  const { limit, newOnly, fixtures } = options;
  const configDir = resolveConfigDir(context, fixtures);
  const dataDir = resolveDataDir(context, fixtures);
  let db;
  try {
    checkConfigDir(configDir);
    const radar = loadRadarConfig(path.join(configDir, "radar.json"));
    const scoreConfig = loadScoreConfig(path.join(configDir, "score.json"));
    const extras = loadResearchConfig(path.join(configDir, "research.json"));
    const profileFile = path.join(configDir, "profile.md");
    const profile = readProfile(profileFile);
    if (profile === null) throw new Error(`${profileFile} is missing or empty.`);
    db = openDb(dataDir);
    const outcome = await runResearch({
      db,
      runClaude:
        context.runClaude ??
        (fixtures ? createFixtureRunClaude(path.join(FIXTURES_DIR, "claude")) : runClaude),
      profile,
      country: radar.country,
      extras,
      criteria: scoreConfig.criteria,
      limit,
      newOnly,
      dataDir,
      now: () => new Date().toISOString(),
      stderr: context.stderr,
    });
    context.stdout(formatResearchSummary(outcome));
    return outcome.failures.length > 0 ? 2 : 0;
  } catch (error) {
    context.stderr(`Research failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    db?.close();
  }
}

/** Each configuration file with the check the commands apply to it; each throws its first problem. */
const CONFIG_CHECKS: readonly (readonly [string, (file: string) => unknown])[] = [
  ["radar.json", loadRadarConfig],
  [
    "profile.md",
    (file) => {
      if (readProfile(file) === null) throw new Error("missing or empty");
    },
  ],
  ["filter.json", loadFilterConfig],
  ["score.json", loadScoreConfig],
  ["research.json", loadResearchConfig],
  ["discovery.json", loadDiscoveryConfig],
  ["watchlist.json", loadWatchlist],
];

/**
 * Loads every file in the configuration directory with the loaders the commands use and prints
 * the directory, then `ok <file>` or `<file>: <problem>` per file, all through `printable`. Exits 0
 * when every file is valid, 1 otherwise. No request, no database, no Claude call.
 */
function configCheck(context: CliContext): number {
  const configDir = resolveConfigDir(context, false);
  context.stdout(`Configuration directory: ${printable(configDir)}\n`);
  try {
    checkConfigDir(configDir);
  } catch (error) {
    context.stderr(`${printable(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  let valid = true;
  for (const [name, load] of CONFIG_CHECKS) {
    const file = path.join(configDir, name);
    try {
      load(file);
      context.stdout(`ok ${name}\n`);
    } catch (error) {
      valid = false;
      const message = error instanceof Error ? error.message : String(error);
      // Drop the loader's "Invalid <kind> config <file>: " prefix: the line names the file once.
      const at = message.indexOf(`${file}: `);
      const problem = at === -1 ? message : message.slice(at + file.length + 2);
      context.stdout(`${name}: ${printable(problem)}\n`);
    }
  }
  return valid ? 0 : 1;
}

/** The profile text, or null when the file is missing or blank. */
function readProfile(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return text.trim() === "" ? null : text;
}

const printableOffers = (offers: readonly { title: string; url: string; score?: number }[]) =>
  offers.map((offer) => ({ ...offer, title: printable(offer.title), url: printable(offer.url) }));

/** How many companies wait for `npm run research`, and how to research them. */
function researchLine(queued: number): string {
  if (queued === 0) return "Research queue: 0 companies waiting.";
  return queued === 1
    ? "Research queue: 1 company waiting. Run npm run research to research it."
    : `Research queue: ${String(queued)} companies waiting. Run npm run research to research them.`;
}

/** The plain-text research summary: counts, dossier paths, failures; no control characters. */
export function formatResearchSummary(outcome: ResearchOutcome): string {
  const lines = [
    `Research: ${String(outcome.researched)} researched, ${String(outcome.prosConsOnly)} pros and cons updated, ${String(outcome.waiting)} waiting, ${String(outcome.failures.length)} failed.`,
  ];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push("", `${title}:`, ...items.map((item) => `  ${item}`));
  };
  section(
    "Dossiers",
    outcome.dossiers.map((dossier) => `${printable(dossier.company)}: ${printable(dossier.file)}`),
  );
  section(
    "Failed",
    outcome.failures.map(
      (failure) => `${printable(failure.company)}: ${printable(failure.reason)}`,
    ),
  );
  return `${lines.join("\n")}\n`;
}

/** One count and its noun: `1 company`, `2 companies`. */
const count = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/**
 * The discovery line and the outcome lists set this scan; an empty list is left out. `countryName`
 * is the radar country, which heads the not-eligible list.
 */
function discoveryLines(discovery: ScanResult["discovery"], countryName: string): string[] {
  const { outcomes } = discovery;
  const failed = discovery.failures.filter((failure) => failure.kind === "verification").length;
  const lines = [
    "",
    `Discovery: ${count(discovery.listed, "company", "companies")} listed on ${count(discovery.sources, "source", "sources")}, ${String(discovery.new)} new, ${String(discovery.verified)} verified, ${String(discovery.waiting)} waiting for the next scan, ${String(failed)} failed.`,
  ];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push("", `${title}:`, ...items.map((item) => `  ${item}`));
  };
  section(
    "Now watched",
    outcomes.watched.map((c) => `${printable(c.name)} (${c.ats} ${printable(c.slug)})`),
  );
  section(
    "Check manually",
    outcomes.manual.map((c) =>
      [c.name, ...(c.careersUrl === null ? [] : [c.careersUrl]), c.reason]
        .map(printable)
        .join("  "),
    ),
  );
  section(
    "Blocked as intermediaries",
    outcomes.blocked.map((c) => `${printable(c.name)}  ${printable(c.reason)}`),
  );
  section(
    `Not hiring in ${countryName}`,
    outcomes.notEligible.map((c) => printable(c.name)),
  );
  return lines;
}

/**
 * The plain-text scan summary: stable order, no colors, no control characters from remote text.
 * `countryName` is the radar country's name.
 */
export function formatSummary(result: ScanResult, countryName: string): string {
  const companies = result.companies.map((company) =>
    company.status === "failed"
      ? { ...company, name: printable(company.name), reason: printable(company.reason) }
      : {
          ...company,
          name: printable(company.name),
          new: printableOffers(company.new),
          gone: printableOffers(company.gone),
          back: printableOffers(company.back),
        },
  );
  const read = companies.flatMap((company) => (company.status === "read" ? [company] : []));
  const failed = companies.flatMap((company) => (company.status === "failed" ? [company] : []));
  const nameWidth = Math.max(0, ...read.map((company) => company.name.length));
  const openWidth = Math.max(0, ...read.map((company) => String(company.open).length));
  const passWidth = Math.max(0, ...read.map((company) => String(company.pass).length));
  const rejected = read.reduce((sum, company) => sum + company.rejected, 0);
  const { scoring } = result;
  const plural = (count: number) => (count === 1 ? "offer" : "offers");

  const lines = [
    `Scan finished: ${String(companies.length)} ${companies.length === 1 ? "company" : "companies"}, ${String(read.length)} read, ${String(failed.length)} failed.`,
  ];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push("", `${title}:`, ...items.map((item) => `  ${item}`));
  };

  if (read.length > 0) {
    lines.push(
      "",
      ...read.map(
        (company) =>
          `${company.name.padEnd(nameWidth)}  ${String(company.open).padStart(openWidth)} open` +
          `   ${String(company.pass).padStart(passWidth)} pass   +${String(company.new.length)} new   -${String(company.gone.length)} gone` +
          `   ~${String(company.back.length)} back`,
      ),
    );
  }
  lines.push(...discoveryLines(result.discovery, countryName));
  lines.push(
    "",
    `Scoring: ${String(scoring.scored)} scored, ${String(scoring.waiting)} waiting for the next scan, ${String(scoring.failures.length)} failed.`,
    researchLine(result.research.queued),
  );
  section("Failed", [
    ...(result.rates.status === "failed"
      ? [`ECB reference rates: ${printable(result.rates.reason)}`]
      : []),
    ...result.discovery.failures.map((failure) =>
      failure.kind === "source"
        ? `${printable(failure.name)}: ${printable(failure.reason)}`
        : `Quick verification of ${printable(failure.name)}: ${printable(failure.reason)}`,
    ),
    ...failed.map((company) => `${company.name} (${company.ats}): ${company.reason}`),
    ...(scoring.profileMissing ? ["profile.md: missing or empty"] : []),
    ...scoring.failures.map(
      (failure) => `Scoring ${printable(failure.label)}: ${printable(failure.reason)}`,
    ),
  ]);
  const offers = (kind: "new" | "back") =>
    read.flatMap((company) =>
      company[kind].map(
        (offer) =>
          `[${company.name}] ${offer.title}  ${offer.score === undefined ? "" : `score ${String(offer.score)}  `}${offer.url}`,
      ),
    );
  section("New", offers("new"));
  section("Back", offers("back"));
  section(
    "Gone",
    read.flatMap((company) => company.gone.map((offer) => `[${company.name}] ${offer.title}`)),
  );
  if (rejected > 0) {
    lines.push(
      "",
      `Rejected by the hard filter: ${String(rejected)} new or reappeared ${plural(rejected)}.`,
    );
  }
  if (scoring.disqualified > 0) {
    lines.push(
      "",
      `Disqualified by scoring: ${String(scoring.disqualified)} new or reappeared ${plural(scoring.disqualified)}.`,
    );
  }
  if (
    read.length > 0 &&
    rejected === 0 &&
    scoring.disqualified === 0 &&
    read.every((company) => company.new.length + company.gone.length + company.back.length === 0)
  ) {
    lines.push("", "No new, gone or reappeared offers.");
  }
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, () => {
      controller.abort();
    });
  }
  process.exitCode = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    signal: controller.signal,
  });
}
