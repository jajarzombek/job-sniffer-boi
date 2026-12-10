import { createHash } from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { Offer } from "./ats/types.ts";
import { CLAUDE_CONCURRENCY, ClaudeError, type RunClaude } from "./claude.ts";
import { mapLimit } from "./concurrency.ts";
import { printable } from "./printable.ts";
import type { RadarConfig } from "./radar.ts";
import { scoreCandidates, upsertScore } from "./db.ts";
import {
  BUILT_IN_DISQUALIFIERS,
  buildScorePrompt,
  SALARY,
  SCORE_PROMPT_VERSION,
  scoreParser,
} from "./prompts/score.ts";

const SCORE_MODEL = "sonnet";

/** A criterion to rate; `description` is null only for the built-in `salary`. */
export interface CriterionDef {
  key: string;
  description: string | null;
  weight: number;
}

/** A user-defined disqualifier; the built-in ones live in `prompts/score.ts`. */
interface DisqualifierDef {
  key: string;
  description: string;
}

export interface ScoreConfig {
  /** In the order of the file, which is the order of the prompt. */
  criteria: CriterionDef[];
  /** User-defined, in the order of the file; asked for after the built-in ones. */
  disqualifiers: DisqualifierDef[];
  limit: number;
}

/** A criterion, disqualifier or extra section key. */
export const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_CRITERIA = 12;
const MAX_DISQUALIFIERS = 10;
const MAX_DESCRIPTION = 300;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isWhole = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Reads and validates `score.json`; throws an error naming the file, the entry and the problem. */
export function loadScoreConfig(file: string): ScoreConfig {
  const fail = (reason: string): never => {
    throw new Error(`Invalid score config ${file}: ${reason}`);
  };
  /** Every unknown and missing key of `value`, in one message. */
  const checkKeys = (value: Record<string, unknown>, allowed: string[], prefix: string): void => {
    const problems = [
      ...Object.keys(value)
        .filter((key) => !allowed.includes(key))
        .map((key) => `"${key}" is not a known key`),
      ...allowed.filter((key) => !(key in value)).map((key) => `"${key}" is missing`),
    ];
    if (problems.length > 0) fail(`${prefix}${problems.join("; ")}`);
  };
  /**
   * Checks one entry's shape and key and returns its label: `<noun> "<key>"` once the key is
   * valid, so later problems name the entry by its key.
   */
  const entryKey = (entry: unknown, list: string, index: number, seen: Set<string>) => {
    const position = `${list}[${String(index)}]`;
    if (!isObject(entry)) return fail(`${position}: must be an object`);
    const { key } = entry;
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
      return fail(
        `${position}: "key" must be a lower-case letter followed by up to 39 lower-case letters, digits or underscores`,
      );
    }
    return { entry, key, repeated: seen.has(key) };
  };
  const checkDescription = (value: unknown, label: string): string => {
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      /[\r\n]/.test(value) ||
      value.length > MAX_DESCRIPTION
    ) {
      return fail(
        `${label}: "description" must be one non-empty line of at most ${String(MAX_DESCRIPTION)} characters`,
      );
    }
    return value;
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
  if (!isObject(data)) return fail("must be a JSON object");
  checkKeys(data, ["criteria", "disqualifiers", "limit"], "");

  const { limit } = data;
  if (!isWhole(limit)) return fail(`"limit" must be a whole number from 0`);

  if (
    !Array.isArray(data.criteria) ||
    data.criteria.length < 1 ||
    data.criteria.length > MAX_CRITERIA
  ) {
    return fail(`"criteria" must be a list of 1 to ${String(MAX_CRITERIA)} criteria`);
  }
  const criteria: CriterionDef[] = [];
  const criterionKeys = new Set<string>();
  for (const [index, value] of (data.criteria as unknown[]).entries()) {
    const { entry, key, repeated } = entryKey(value, "criteria", index, criterionKeys);
    const label = `criterion "${key}"`;
    if (repeated) fail(`${label}: the key is repeated`);
    criterionKeys.add(key);
    if (key === SALARY && "description" in entry) {
      fail(`${label}: salary is built in and takes no description`);
    }
    checkKeys(
      entry,
      key === SALARY ? ["key", "weight"] : ["key", "description", "weight"],
      `${label}: `,
    );
    const description = key === SALARY ? null : checkDescription(entry.description, label);
    const { weight } = entry;
    if (!isWhole(weight)) return fail(`${label}: "weight" must be a whole number from 0`);
    criteria.push({ key, description, weight });
  }
  const sum = criteria.reduce((total, c) => total + c.weight, 0);
  if (sum !== 100) fail(`the weights must sum to 100, not ${String(sum)}`);

  if (!Array.isArray(data.disqualifiers) || data.disqualifiers.length > MAX_DISQUALIFIERS) {
    return fail(
      `"disqualifiers" must be a list of 0 to ${String(MAX_DISQUALIFIERS)} disqualifiers`,
    );
  }
  const disqualifiers: DisqualifierDef[] = [];
  const disqualifierKeys = new Set<string>();
  for (const [index, value] of (data.disqualifiers as unknown[]).entries()) {
    const { entry, key, repeated } = entryKey(value, "disqualifiers", index, disqualifierKeys);
    const label = `disqualifier "${key}"`;
    if (repeated) fail(`${label}: the key is repeated`);
    disqualifierKeys.add(key);
    if ((BUILT_IN_DISQUALIFIERS as readonly string[]).includes(key)) {
      fail(`${label}: ${key} is built in`);
    }
    checkKeys(entry, ["key", "description"], `${label}: `);
    disqualifiers.push({ key, description: checkDescription(entry.description, label) });
  }
  return { criteria, disqualifiers, limit };
}

/**
 * Sum of rating times weight over the configured criteria, divided by 5 and rounded: 20 to 100.
 * Null when a configured criterion has no rating: the score was made with other criteria.
 * Ratings for criteria no longer configured are ignored.
 */
export function weightedScore(
  ratings: Record<string, number>,
  criteria: readonly CriterionDef[],
): number | null {
  let sum = 0;
  for (const { key, weight } of criteria) {
    // hasOwn: a key such as `constructor` must not resolve to Object.prototype.
    const rating = Object.hasOwn(ratings, key) ? ratings[key] : undefined;
    if (rating === undefined) return null;
    sum += rating * weight;
  }
  return Math.round(sum / 5);
}

/**
 * sha256 of the score prompt's inputs: the offer's title, locations, workplace and employment
 * type, compensation and description, the profile, the radar country code, currency, salary
 * minimum and target, the criteria and user-defined disqualifiers (keys and descriptions, in
 * order) and the prompt version. Weights and `limit` are not part of it. The country name is
 * left out on purpose, although the prompt renders it: renaming the same country (same code)
 * does not rescore.
 */
export function inputHash(
  offer: Offer,
  profile: string,
  radar: RadarConfig,
  score: Pick<ScoreConfig, "criteria" | "disqualifiers">,
): string {
  const canonical = JSON.stringify([
    offer.title,
    offer.locations,
    offer.workplaceType,
    offer.employmentType,
    offer.compensation,
    offer.description,
    profile,
    radar.country.code,
    radar.currency,
    radar.salary.minPerYear,
    radar.salary.targetPerYear,
    score.criteria.map((c) => [c.key, c.description]),
    score.disqualifiers.map((d) => [d.key, d.description]),
    SCORE_PROMPT_VERSION,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export interface ScoringFailure {
  /** `[Company] Title` of the offer. */
  label: string;
  reason: string;
}

interface ScoringOutcome {
  scored: number;
  /** Offers to score that were left for a later scan by the limit. */
  waiting: number;
  failures: ScoringFailure[];
  /** `profile.md` was missing or empty, so nothing was scored. */
  profileMissing: boolean;
}

/**
 * Scores the open `pass` offers with no score or a changed input hash, newest first, at most
 * `config.limit` calls, in batches of `CLAUDE_CONCURRENCY` calls at once. A progress line goes to
 * stderr as each call starts. After each batch, each result is written on its own in input order,
 * before the next batch starts; a failed call keeps the previous score, is logged to stderr and
 * counts toward the limit. A null profile
 * scores nothing.
 */
export async function scoreOffers({
  db,
  runClaude,
  profile,
  config,
  radar,
  now,
  stderr,
}: {
  db: DatabaseSync;
  runClaude: RunClaude;
  profile: string | null;
  config: ScoreConfig;
  radar: RadarConfig;
  now: () => string;
  stderr: (text: string) => void;
}): Promise<ScoringOutcome> {
  if (profile === null) {
    // Without a profile no hash can be compared, so only the unscored offers count as waiting.
    const unscored = scoreCandidates(db, null);
    return { scored: 0, waiting: unscored.length, failures: [], profileMissing: true };
  }
  const candidates = scoreCandidates(db, (offer) => inputHash(offer, profile, radar, config));
  const batch = candidates.slice(0, config.limit);
  const parse = scoreParser(config);
  let scored = 0;
  const failures: ScoringFailure[] = [];
  // Batches of CLAUDE_CONCURRENCY: the calls run side by side, then the batch is written and its
  // failures logged in input order before the next batch starts.
  for (let start = 0; start < batch.length; start += CLAUDE_CONCURRENCY) {
    const slice = batch.slice(start, start + CLAUDE_CONCURRENCY);
    const answers = await mapLimit(slice, CLAUDE_CONCURRENCY, async (candidate, index) => {
      const { companyName, offer } = candidate;
      stderr(
        `Scoring [${printable(companyName)}] ${printable(offer.title)} (${String(start + index + 1)}/${String(batch.length)})...\n`,
      );
      const prompt = buildScorePrompt(profile, offer, { radar, score: config });
      try {
        return {
          candidate,
          answer: await runClaude(prompt, { model: SCORE_MODEL, tools: [], parse }),
        };
      } catch (error) {
        if (error instanceof ClaudeError) return { candidate, answer: error };
        throw error;
      }
    });
    for (const { candidate, answer } of answers) {
      const { id, companyName, offer } = candidate;
      if (answer instanceof ClaudeError) {
        const failure = { label: `[${companyName}] ${offer.title}`, reason: answer.message };
        stderr(
          `Scoring failed for ${printable(failure.label)} (${printable(offer.url)}): ${printable(failure.reason)}\n`,
        );
        failures.push(failure);
        continue;
      }
      upsertScore(db, id, answer, {
        inputHash: inputHash(offer, profile, radar, config),
        model: SCORE_MODEL,
        scoredAt: now(),
      });
      scored++;
    }
  }
  return { scored, waiting: candidates.length - batch.length, failures, profileMissing: false };
}
