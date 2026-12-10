import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { UnexpectedShapeError } from "./ats/shape.ts";
import type { Offer } from "./ats/types.ts";
import { CLAUDE_CONCURRENCY, ClaudeError, type RunClaude } from "./claude.ts";
import { mapLimit } from "./concurrency.ts";
import {
  countUnverified,
  type DiscoveryCandidate,
  discoveryCandidates,
  inTransaction,
  recordVerification,
  recordVerificationFailure,
  upsertDiscovered,
} from "./db.ts";
import { FetchError, type FetchText } from "./fetch.ts";
import { printable } from "./printable.ts";
import type { RadarConfig } from "./radar.ts";
import {
  buildVerifyPrompt,
  parseVerification,
  type Verification,
  VERIFY_MODEL,
} from "./prompts/verify.ts";
import { europeanRemote } from "./sources/europeanremote.ts";
import { justJoinIt } from "./sources/justjoinit.ts";
import {
  SOURCE_NAMES,
  type Source,
  type SourceCompany,
  type SourceName,
  SourceShapeError,
} from "./sources/types.ts";
import { workRemotely } from "./sources/workremotely.ts";
import type { WatchlistEntry } from "./watchlist.ts";

const SOURCES: Record<SourceName, Source> = {
  workremotely: workRemotely,
  europeanremote: europeanRemote,
  justjoinit: justJoinIt,
};

const ATS_LABELS: Record<WatchlistEntry["ats"], string> = {
  ashby: "Ashby",
  greenhouse: "Greenhouse",
  lever: "Lever",
  workable: "Workable",
};

/** Verification may search and read the web, nothing else. */
const VERIFY_TOOLS = ["WebSearch", "WebFetch"];

export interface DiscoveryConfig {
  sources: SourceName[];
  /** Verification calls per scan; 0 turns verification off. */
  limit: number;
}

/** Reads and validates `discovery.json`; throws an error naming the file and the problem. */
export function loadDiscoveryConfig(file: string): DiscoveryConfig {
  const fail = (reason: string): never => {
    throw new Error(`Invalid discovery config ${file}: ${reason}`);
  };

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return fail(`cannot read the file (${(error as Error).message})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return fail(`not valid JSON (${(error as Error).message})`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return fail("must be a JSON object");
  }
  const fields = data as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (key !== "sources" && key !== "limit") fail(`"${key}" is not a known key`);
  }
  for (const key of ["sources", "limit"]) {
    if (!(key in fields)) fail(`"${key}" is missing`);
  }

  const { sources, limit } = fields;
  if (!Array.isArray(sources)) return fail(`"sources" must be a list of source names`);
  const names = sources.map((entry: unknown, index): SourceName => {
    const name = SOURCE_NAMES.find((known) => known === entry);
    if (name === undefined) {
      return fail(
        `"sources[${String(index)}]": unknown source ${JSON.stringify(entry)} (known: ${SOURCE_NAMES.join(", ")})`,
      );
    }
    if (sources.indexOf(entry) !== index) fail(`source "${name}" is listed more than once`);
    return name;
  });
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
    return fail(`"limit" must be a whole number from 0`);
  }
  return { sources: names, limit };
}

/** Legal suffixes as word sequences; one is dropped from the end of a name. */
const LEGAL_SUFFIXES = [
  ["inc"],
  ["ltd"],
  ["limited"],
  ["llc"],
  ["gmbh"],
  ["corp"],
  ["sp", "z", "o", "o"],
  ["s", "a"],
  ["sa"],
  ["ab"],
  ["bv"],
  ["b", "v"],
  ["oy"],
  ["as"],
  ["sas"],
];

/** Lowercase letters NFKD does not decompose into a base letter and a mark. */
const FOLDS: Record<string, string> = { ł: "l", ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d" };

/**
 * The name a discovered company is stored under: accents, case, punctuation and one trailing legal
 * suffix (Inc, Ltd, sp. z o.o., S.A. ...) do not count. Only letters and digits remain, non-Latin
 * ones included; may be empty.
 */
export function companyKey(name: string): string {
  const words = name
    .toLowerCase()
    .replace(/[łøæœßđ]/g, (char) => FOLDS[char] ?? char)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
  const suffix = LEGAL_SUFFIXES.find(
    (parts) =>
      parts.length < words.length &&
      parts.every((part, index) => words[words.length - parts.length + index] === part),
  );
  return (suffix ? words.slice(0, words.length - suffix.length) : words).join("");
}

/** What a schema-valid answer leads to; `board_check` reads the board before watching. */
export type Outcome = "blocked" | "not_eligible" | "manual" | "board_check";

/** Maps a verification answer to its outcome, per the design's outcome table. */
export function outcomeOf(verification: Verification): Outcome {
  if (verification.kind === "intermediary") return "blocked";
  if (verification.kind === "unclear") return "manual";
  if (verification.hiresInCountry === "no") return "not_eligible";
  if (verification.ats === "other" || verification.ats === "unknown") return "manual";
  return "board_check";
}

interface DiscoveryFailure {
  /** A source that could not be read, or a company whose verification failed. */
  kind: "source" | "verification";
  /** The source label or the company name. */
  name: string;
  reason: string;
}

export interface DiscoveryResult {
  /** Sources enabled in `discovery.json`. */
  sources: number;
  /** Distinct companies (by key) the sources listed this scan, watchlist names left out. */
  listed: number;
  /** Companies stored for the first time this scan. */
  new: number;
  /** Verifications that ended with an outcome. */
  verified: number;
  /** Unverified companies left for a later scan by the limit. */
  waiting: number;
  /** Outcomes set this scan. */
  outcomes: {
    watched: WatchlistEntry[];
    manual: { name: string; careersUrl: string | null; reason: string }[];
    blocked: { name: string; reason: string }[];
    notEligible: { name: string }[];
  };
  failures: DiscoveryFailure[];
}

interface DiscoverOptions {
  db: DatabaseSync;
  fetchText: FetchText;
  runClaude: RunClaude;
  /** Reads a board through the ATS adapter; its offers are discarded. */
  readBoard: (entry: WatchlistEntry) => Promise<Offer[]>;
  config: DiscoveryConfig;
  watchlist: readonly WatchlistEntry[];
  /** The radar country: verification asks about it and WorkRemotely.eu is filtered to it. */
  country: RadarConfig["country"];
  /** ISO 8601 UTC time. */
  now: () => string;
  /** Failed verifications are logged here. */
  stderr: (text: string) => void;
}

/** Reads one source; a failed request, a changed page or an empty one is a failure. */
async function readSource(
  source: Source,
  fetchText: FetchText,
  country: RadarConfig["country"],
): Promise<SourceCompany[] | DiscoveryFailure> {
  const failure = (reason: string): DiscoveryFailure => ({
    kind: "source",
    name: source.label,
    reason,
  });
  try {
    const companies = source.parse(await fetchText(source.url), country);
    if (companies.length === 0) {
      return failure("no companies found (the page format may have changed)");
    }
    return companies;
  } catch (error) {
    if (error instanceof FetchError || error instanceof SourceShapeError) {
      return failure(error.message);
    }
    throw error;
  }
}

/**
 * Reads the enabled sources (one request each) and stores the names found, all in one
 * transaction, skipping names on the watchlist. Returns how many keys were listed and new.
 */
async function storeNames(
  { db, fetchText, config, watchlist, country, now }: DiscoverOptions,
  failures: DiscoveryFailure[],
): Promise<{ listed: number; new: number }> {
  const found = new Map<string, { name: string; sources: SourceName[]; link: string | null }>();
  for (const name of config.sources) {
    const companies = await readSource(SOURCES[name], fetchText, country);
    if (!Array.isArray(companies)) {
      failures.push(companies);
      continue;
    }
    for (const company of companies) {
      const key = companyKey(company.name);
      if (key === "") continue;
      const entry = found.get(key);
      if (entry === undefined) {
        found.set(key, { name: company.name, sources: [name], link: company.link });
      } else {
        if (!entry.sources.includes(name)) entry.sources.push(name);
        entry.link ??= company.link;
      }
    }
  }
  const watched = new Set(watchlist.map((entry) => companyKey(entry.name)));
  const discovered = [...found].filter(([key]) => !watched.has(key));
  const time = now();
  const added = inTransaction(
    db,
    () =>
      discovered.filter(([key, company]) => upsertDiscovered(db, { key, ...company }, time)).length,
  );
  return { listed: discovered.length, new: added };
}

type BoardCheck = { status: "watched" | "manual"; reason: string } | { failed: string };

/** Reads the board once: an answer watches the company, a 404 or bad shape sends it to check manually. */
async function checkBoard(
  entry: WatchlistEntry,
  readBoard: DiscoverOptions["readBoard"],
  reason: string,
): Promise<BoardCheck> {
  const board = `${ATS_LABELS[entry.ats]} board "${entry.slug}"`;
  try {
    await readBoard(entry);
    return { status: "watched", reason };
  } catch (error) {
    if (error instanceof FetchError && error.status === 404) {
      return { status: "manual", reason: `${board} not found (HTTP 404).` };
    }
    if (error instanceof UnexpectedShapeError) {
      return { status: "manual", reason: `${board} answered with an unexpected shape.` };
    }
    if (error instanceof FetchError) return { failed: `${board}: ${error.message}` };
    throw error;
  }
}

/** A schema-valid verification answer, or why the call failed. */
type Answer = { verification: Verification } | { failed: string };

/** Asks Claude to verify one company; a `ClaudeError` becomes a failure, anything else is thrown. */
async function ask(
  company: DiscoveryCandidate,
  runClaude: RunClaude,
  country: RadarConfig["country"],
): Promise<Answer> {
  try {
    const verification = await runClaude(
      buildVerifyPrompt(
        { ...company, sources: company.sources.map((s) => SOURCES[s].label) },
        country,
      ),
      { model: VERIFY_MODEL, tools: VERIFY_TOOLS, parse: parseVerification },
    );
    return { verification };
  } catch (error) {
    if (error instanceof ClaudeError) return { failed: error.message };
    throw error;
  }
}

/**
 * Turns one answer into an outcome, reading the board when needed, and stores it; returns a
 * failure reason, or null on success.
 */
async function settle(
  company: DiscoveryCandidate,
  answer: Answer,
  { db, readBoard, now }: DiscoverOptions,
  outcomes: DiscoveryResult["outcomes"],
): Promise<string | null> {
  if ("failed" in answer) return answer.failed;
  const { verification } = answer;
  const { name } = company;
  const outcome = outcomeOf(verification);
  let status: "watched" | "manual" | "blocked" | "not_eligible";
  let reason = verification.reason;
  if (outcome === "board_check") {
    const ats = verification.ats as WatchlistEntry["ats"];
    const entry = { name, ats, slug: verification.atsSlug ?? "" };
    const check = await checkBoard(entry, readBoard, reason);
    if ("failed" in check) return check.failed;
    ({ status, reason } = check);
  } else {
    status = outcome;
  }
  recordVerification(db, company.id, verification, {
    status,
    reason,
    model: VERIFY_MODEL,
    verifiedAt: now(),
  });
  if (status === "watched") {
    outcomes.watched.push({
      name,
      ats: verification.ats as WatchlistEntry["ats"],
      slug: verification.atsSlug ?? "",
    });
  }
  if (status === "manual")
    outcomes.manual.push({ name, careersUrl: verification.careersUrl, reason });
  if (status === "blocked") outcomes.blocked.push({ name, reason });
  if (status === "not_eligible") outcomes.notEligible.push({ name });
  return null;
}

/**
 * One discovery step of a scan: reads the enabled sources and stores new names, then verifies at
 * most `config.limit` pending companies (fewest failures, then earliest found; in batches of
 * `CLAUDE_CONCURRENCY` calls at once) and checks the board of each product company on a supported
 * ATS, one board at a time in input order after its batch's calls. Source and verification failures are
 * reported, never thrown; any other error is rethrown.
 */
export async function discover(options: DiscoverOptions): Promise<DiscoveryResult> {
  const { db, config, stderr } = options;
  const failures: DiscoveryFailure[] = [];
  const names = await storeNames(options, failures);

  const outcomes: DiscoveryResult["outcomes"] = {
    watched: [],
    manual: [],
    blocked: [],
    notEligible: [],
  };
  // A pending name later added to the watchlist is the user's to scan: never verified, not waiting.
  const watched = options.watchlist.map((entry) => companyKey(entry.name));
  const waiting = Math.max(0, countUnverified(db, watched) - config.limit);
  let verified = 0;
  const candidates = discoveryCandidates(db, config.limit, watched);
  // Batches of CLAUDE_CONCURRENCY: the batch's Claude calls run side by side, then its board reads
  // (fetchText) and writes follow one at a time in input order, before the next batch starts. An
  // interrupted scan loses at most one batch of answers.
  for (let start = 0; start < candidates.length; start += CLAUDE_CONCURRENCY) {
    const slice = candidates.slice(start, start + CLAUDE_CONCURRENCY);
    const answers = await mapLimit(slice, CLAUDE_CONCURRENCY, async (company, index) => {
      stderr(
        `Verifying [${printable(company.name)}] (${String(start + index + 1)}/${String(candidates.length)})...\n`,
      );
      return { company, answer: await ask(company, options.runClaude, options.country) };
    });
    for (const { company, answer } of answers) {
      const reason = await settle(company, answer, options, outcomes);
      if (reason === null) {
        verified++;
        continue;
      }
      recordVerificationFailure(db, company.id);
      stderr(`Quick verification of ${printable(company.name)} failed: ${printable(reason)}\n`);
      failures.push({ kind: "verification", name: company.name, reason });
    }
  }
  return { sources: config.sources.length, ...names, verified, waiting, outcomes, failures };
}
