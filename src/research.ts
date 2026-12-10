import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ClaudeError, type RunClaude } from "./claude.ts";
import {
  dossierOwner,
  dropResearch,
  enqueueResearch,
  inTransaction,
  recordResearchFailure,
  researchCandidates,
  researchQueue,
  type ResearchCompanyRow,
  type ResearchQueueEntry,
  storeDossier,
} from "./db.ts";
import { boardUrl, dossierFileName, renderDossier } from "./dossier.ts";
import {
  buildFindingsPrompt,
  buildProsConsPrompt,
  FINDINGS_PROMPT_VERSION,
  type Findings,
  findingsParser,
  parseProsCons,
  PROS_CONS_PROMPT_VERSION,
  type ResearchCompany,
} from "./prompts/research.ts";
import type { RadarConfig } from "./radar.ts";
import { weightedScore, type CriterionDef } from "./score.ts";
import { type Section, sectionsFor } from "./sections.ts";
import { printable } from "./printable.ts";

/** Findings older than this many days are researched again. */
const STALE_DAYS = 183;
const RESEARCH_MODEL = "opus";
/** Web research takes minutes; pros and cons keep the default limit. */
const FINDINGS_TIMEOUT_MS = 1_200_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * sha256 of the findings prompt's inputs (name, ATS, slug, board URL, the radar country code, the
 * extra sections' keys and descriptions in order) and its version. Offers are not part of it:
 * offer churn must not trigger new research. The country name and the extra headings are left
 * out on purpose, although they reach the dossier: renaming the same country (same code) does not
 * re-research, and a heading only reaches the pros-and-cons prompt.
 */
export function findingsHash(
  company: { name: string; ats: string; slug: string },
  country: RadarConfig["country"],
  extras: readonly Section[],
): string {
  return sha256([
    company.name,
    company.ats,
    company.slug,
    boardUrl(company.ats, company.slug),
    country.code,
    extras.map(({ key, description }) => [key, description]),
    FINDINGS_PROMPT_VERSION,
  ]);
}

/**
 * sha256 of the findings, the profile text, the extra sections' headings (they head the findings
 * in the prompt) and the pros-and-cons prompt version.
 */
export function prosConsHash(
  findings: Findings,
  profile: string,
  extras: readonly Section[],
): string {
  return sha256([
    findings,
    profile,
    extras.map(({ heading }) => heading),
    PROS_CONS_PROMPT_VERSION,
  ]);
}

/** Findings made more than 183 days before `now`. */
function isStale(findingsAt: string, now: string): boolean {
  return Date.parse(now) - Date.parse(findingsAt) > STALE_DAYS * DAY_MS;
}

/** Whether the findings must be made again: no dossier, other findings inputs or stale findings. */
function needsFindings(
  company: ResearchCompanyRow,
  country: RadarConfig["country"],
  extras: readonly Section[],
  now: string,
): boolean {
  const { dossier } = company;
  if (dossier === null) return true;
  return (
    dossier.findingsHash !== findingsHash(company, country, extras) ||
    isStale(dossier.findingsAt, now)
  );
}

/**
 * Whether a company needs research: new findings, or (only when the profile is known) pros and
 * cons made from other findings, another profile or other extra headings.
 */
function needsResearch(
  company: ResearchCompanyRow,
  profile: string | null,
  country: RadarConfig["country"],
  extras: readonly Section[],
  now: string,
): boolean {
  if (needsFindings(company, country, extras, now)) return true;
  const { dossier } = company;
  return (
    profile !== null &&
    dossier !== null &&
    dossier.prosConsHash !== prosConsHash(dossier.findings, profile, extras)
  );
}

/**
 * Brings the research queue up to date in one transaction: queues each company with a matching
 * offer that needs research, keeping an existing entry, and removes `offer` entries of companies
 * that no longer qualify or need research. `requested` entries are never removed. Returns the
 * queue length.
 */
export function syncResearchQueue({
  db,
  profile,
  country,
  extras,
  now,
}: {
  db: DatabaseSync;
  /** The text of `profile.md`; null skips the pros-and-cons check. */
  profile: string | null;
  /** The radar country; findings made for another country are made again. */
  country: RadarConfig["country"];
  /** The extra sections of `research.json`; a changed definition is researched again. */
  extras: readonly Section[];
  /** ISO 8601 UTC time. */
  now: () => string;
}): number {
  const time = now();
  return inTransaction(db, () => {
    const needed = new Set<number>();
    for (const company of researchCandidates(db)) {
      if (!needsResearch(company, profile, country, extras, time)) continue;
      needed.add(company.companyId);
      enqueueResearch(db, company.companyId, "offer", time);
    }
    for (const entry of researchQueue(db)) {
      if (!needed.has(entry.companyId)) dropResearch(db, entry.companyId);
    }
    return researchQueue(db).length;
  });
}

interface ResearchFailure {
  company: string;
  reason: string;
}

export interface ResearchOutcome {
  /** Companies researched with both calls. */
  researched: number;
  /** Companies whose pros and cons alone were made again from the stored findings. */
  prosConsOnly: number;
  /** Queued companies left for a later run by the limit. */
  waiting: number;
  failures: ResearchFailure[];
  /** Each dossier written, with its absolute path. */
  dossiers: { company: string; file: string }[];
}

/** Requested entries first by queued time; then fewer attempts, best score, queued time, id. */
function queueOrder(criteria: readonly CriterionDef[]) {
  // A score made with other criteria has no weighted score and counts as unscored (-1).
  const best = (entry: ResearchQueueEntry) =>
    Math.max(-1, ...entry.ratings.map((ratings) => weightedScore(ratings, criteria) ?? -1));
  return (a: ResearchQueueEntry, b: ResearchQueueEntry): number => {
    const requested = Number(b.reason === "requested") - Number(a.reason === "requested");
    if (requested !== 0) return requested;
    if (a.reason === "offer") {
      if (a.attempts !== b.attempts) return a.attempts - b.attempts;
      if (best(a) !== best(b)) return best(b) - best(a);
    }
    if (a.queuedAt !== b.queuedAt) return a.queuedAt < b.queuedAt ? -1 : 1;
    return a.companyId - b.companyId;
  };
}

/** Writes the file through a temporary file and a rename, so a reader never sees half of it. */
function writeDossierFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Syncs the queue, then researches at most `limit` queued companies in queue order, one at a
 * time; with `newOnly`, only queued companies without a dossier. Both calls when the entry is requested or the findings must be made again; otherwise
 * only the pros-and-cons call with the stored findings. A success writes
 * `<dataDir>/companies/<file>` and stores the dossier; a `ClaudeError` keeps everything as it was
 * and counts a failed attempt, as does a dossier file name already used by another company's
 * dossier (checked before any call). Any other error (a file system error) ends the run.
 */
export async function runResearch({
  db,
  runClaude,
  profile,
  country,
  extras,
  criteria,
  limit,
  newOnly = false,
  dataDir,
  now,
  stderr,
}: {
  db: DatabaseSync;
  runClaude: RunClaude;
  /** The text of `profile.md`, never sent to the call with web tools. */
  profile: string;
  /** The radar country, named in both prompts and the dossier. */
  country: RadarConfig["country"];
  /** The extra sections of `research.json`, asked for before `downsides`. */
  extras: readonly Section[];
  /** The configured criteria, for the best weighted score in queue order. */
  criteria: readonly CriterionDef[];
  limit: number;
  /** Skip queued companies that already have a dossier; they keep waiting. */
  newOnly?: boolean;
  dataDir: string;
  /** ISO 8601 UTC time. */
  now: () => string;
  stderr: (text: string) => void;
}): Promise<ResearchOutcome> {
  syncResearchQueue({ db, profile, country, extras, now });
  const sections = sectionsFor(country, extras);
  const parseFindings = findingsParser(sections);
  const queue = researchQueue(db).sort(queueOrder(criteria));
  const batch = queue.filter((entry) => !newOnly || entry.dossier === null).slice(0, limit);
  const outcome: ResearchOutcome = {
    researched: 0,
    prosConsOnly: 0,
    waiting: queue.length - batch.length,
    failures: [],
    dossiers: [],
  };

  const fail = (entry: ResearchQueueEntry, reason: string): void => {
    stderr(`Research failed for [${printable(entry.name)}]: ${printable(reason)}\n`);
    recordResearchFailure(db, entry.companyId, reason, now());
    outcome.failures.push({ company: entry.name, reason });
  };

  for (const [index, entry] of batch.entries()) {
    stderr(
      `Researching [${printable(entry.name)}] (${String(index + 1)}/${String(batch.length)})...\n`,
    );
    const company: ResearchCompany = {
      name: entry.name,
      ats: entry.ats,
      slug: entry.slug,
      boardUrl: boardUrl(entry.ats, entry.slug),
    };
    const full = entry.reason === "requested" || needsFindings(entry, country, extras, now());
    const file = dossierFileName(entry.ats, entry.slug);
    const owner = dossierOwner(db, file);
    if (owner !== undefined && owner.companyId !== entry.companyId) {
      fail(entry, `dossier file ${file} already belongs to [${owner.name}]`);
      continue;
    }
    try {
      let findings: Findings;
      let findingsAt: string;
      if (full || entry.dossier === null) {
        findings = await runClaude(buildFindingsPrompt(company, sections), {
          model: RESEARCH_MODEL,
          tools: ["WebSearch", "WebFetch"],
          parse: parseFindings,
          timeoutMs: FINDINGS_TIMEOUT_MS,
        });
        findingsAt = now();
      } else {
        ({ findings, findingsAt } = entry.dossier);
      }
      const prosCons = await runClaude(buildProsConsPrompt(company, findings, profile, sections), {
        model: RESEARCH_MODEL,
        tools: [],
        parse: parseProsCons,
      });
      const filePath = path.join(dataDir, "companies", file);
      writeDossierFile(
        filePath,
        renderDossier(
          company,
          findings,
          prosCons,
          { researchedAt: findingsAt.slice(0, 10), model: RESEARCH_MODEL },
          sections,
        ),
      );
      storeDossier(db, entry.companyId, {
        file,
        findings,
        findingsHash: findingsHash(company, country, extras),
        findingsAt,
        prosCons,
        prosConsHash: prosConsHash(findings, profile, extras),
        prosConsAt: now(),
        model: RESEARCH_MODEL,
      });
      if (full) outcome.researched++;
      else outcome.prosConsOnly++;
      outcome.dossiers.push({ company: entry.name, file: filePath });
    } catch (error) {
      if (!(error instanceof ClaudeError)) throw error;
      fail(entry, error.message);
    }
  }
  return outcome;
}
