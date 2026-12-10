import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Offer } from "./ats/types.ts";
import type { FilterResult } from "./filter.ts";
import type { Findings, ProsCons } from "./prompts/research.ts";
import type { Score } from "./prompts/score.ts";
import type { Verification } from "./prompts/verify.ts";
import type { SourceName } from "./sources/types.ts";
import type { WatchlistEntry } from "./watchlist.ts";

/** Migration n lives at index n - 1; `PRAGMA user_version` holds the last one applied. */
const MIGRATIONS = [
  `
  CREATE TABLE companies (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    ats TEXT NOT NULL,
    ats_slug TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (ats, ats_slug)
  );
  CREATE TABLE offers (
    id INTEGER PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id),
    ats TEXT NOT NULL,
    ats_id TEXT NOT NULL,
    title TEXT NOT NULL,
    department TEXT,
    team TEXT,
    employment_type TEXT,
    workplace_type TEXT,
    is_remote INTEGER,
    locations TEXT NOT NULL,
    url TEXT NOT NULL,
    published_at TEXT,
    compensation TEXT,
    description TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    gone_at TEXT,
    UNIQUE (ats, ats_id)
  );
  CREATE INDEX offers_company ON offers(company_id);
  CREATE TABLE scans (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    fixtures INTEGER NOT NULL,
    exit_code INTEGER
  );
  `,
  `
  ALTER TABLE offers ADD COLUMN filter_verdict TEXT
    CHECK (filter_verdict IN ('pass', 'reject'));
  ALTER TABLE offers ADD COLUMN filter_reasons TEXT
    CHECK (filter_reasons IS NULL OR json_valid(filter_reasons));
  ALTER TABLE offers ADD COLUMN filtered_at TEXT;
  `,
  `
  CREATE TABLE scores (
    offer_id INTEGER PRIMARY KEY REFERENCES offers(id),
    ratings TEXT NOT NULL CHECK (json_valid(ratings)),
    disqualifiers TEXT NOT NULL CHECK (json_valid(disqualifiers)),
    disqualified INTEGER NOT NULL CHECK (disqualified IN (0, 1)),
    input_hash TEXT NOT NULL,
    model TEXT NOT NULL,
    scored_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE research_queue (
    company_id INTEGER PRIMARY KEY REFERENCES companies(id),
    reason TEXT NOT NULL CHECK (reason IN ('offer', 'requested')),
    queued_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error TEXT,
    last_attempt_at TEXT
  );
  CREATE TABLE dossiers (
    company_id INTEGER PRIMARY KEY REFERENCES companies(id),
    file TEXT NOT NULL UNIQUE CHECK (file GLOB '*.md' AND file NOT GLOB '*/*'),
    findings TEXT NOT NULL CHECK (json_valid(findings)),
    findings_hash TEXT NOT NULL,
    findings_at TEXT NOT NULL,
    pros_cons TEXT NOT NULL CHECK (json_valid(pros_cons)),
    pros_cons_hash TEXT NOT NULL,
    pros_cons_at TEXT NOT NULL,
    model TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE offer_tracking (
    offer_id INTEGER PRIMARY KEY REFERENCES offers(id),
    status TEXT NOT NULL CHECK (status IN ('new', 'interesting', 'applied', 'rejected')),
    note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 4000),
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE discovered_companies (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE CHECK (name_key <> ''),
    sources TEXT NOT NULL CHECK (json_valid(sources)),
    link TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'watched', 'manual', 'blocked', 'not_eligible')),
    verify_failures INTEGER NOT NULL DEFAULT 0 CHECK (verify_failures >= 0),
    kind TEXT CHECK (kind IN ('product', 'intermediary', 'unclear')),
    summary TEXT,
    hires_in_country TEXT CHECK (hires_in_country IN ('yes', 'no', 'unknown')),
    ats TEXT CHECK (ats IN ('ashby', 'greenhouse', 'lever', 'workable', 'other', 'unknown')),
    ats_slug TEXT,
    careers_url TEXT,
    reason TEXT,
    model TEXT,
    verified_at TEXT,
    CHECK ((status = 'pending') = (verified_at IS NULL)),
    CHECK (status <> 'blocked' OR kind = 'intermediary'),
    CHECK (status <> 'watched'
           OR (ats IN ('ashby', 'greenhouse', 'lever', 'workable') AND ats_slug IS NOT NULL))
  );
  CREATE INDEX discovered_companies_status ON discovered_companies(status);
  CREATE TRIGGER discovered_companies_blocked_stays_blocked
    BEFORE UPDATE OF status ON discovered_companies
    WHEN OLD.status = 'blocked' AND NEW.status <> 'blocked'
    BEGIN SELECT RAISE(ABORT, 'a blocked company stays blocked'); END;
  `,
];

function migrate(db: DatabaseSync): void {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  MIGRATIONS.slice(version).forEach((sql, offset) => {
    inTransaction(db, () => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${String(version + offset + 1)}`);
    });
  });
}

/** Runs `fn` in one transaction: commits when it returns, rolls back when it throws. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Opens an existing `<dataDir>/jobs.db` read-write with foreign keys enforced and a 5 s busy
 * timeout, applying pending migrations; never creates the directory or the file. A missing file
 * or `user_version` 0 fails with an error naming the path; a newer database is left as it is.
 */
export function openExistingDb(dataDir: string): DatabaseSync {
  const file = path.join(dataDir, "jobs.db");
  if (!fs.existsSync(file)) throw new Error(`Database ${file} does not exist`);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 5000 });
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version < 1) throw new Error("it has not been initialised (user_version 0)");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db?.close();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Database ${file} cannot be opened: ${reason}`, { cause: error });
  }
}

/**
 * Opens `<dataDir>/jobs.db` with foreign keys enforced and a 5 s busy timeout, creating the
 * directory and applying pending migrations; every failure names the path.
 */
export function openDb(dataDir: string): DatabaseSync {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Data directory ${dataDir} cannot be created or written: ${reason}`, {
      cause: error,
    });
  }
  const file = path.join(dataDir, "jobs.db");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 5000 });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db?.close();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Database ${file} cannot be opened: ${reason}`, { cause: error });
  }
}

/** Inserts the company, or updates its name; returns its id. */
export function upsertCompany(
  db: DatabaseSync,
  company: { name: string; ats: string; slug: string },
  now: string,
): number {
  const row = db
    .prepare(
      `INSERT INTO companies (name, ats, ats_slug, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (ats, ats_slug) DO UPDATE SET name = excluded.name
       RETURNING id`,
    )
    .get(company.name, company.ats, company.slug, now);
  return Number(row?.id);
}

export interface StoredOffer {
  id: number;
  atsId: string;
  title: string;
  url: string;
  goneAt: string | null;
  /** NULL for rows stored before the hard filter existed. */
  filterVerdict: FilterResult["verdict"] | null;
}

/** Every offer stored for the company, open or gone. */
export function storedOffers(db: DatabaseSync, companyId: number): StoredOffer[] {
  return db
    .prepare(
      "SELECT id, ats_id, title, url, gone_at, filter_verdict FROM offers WHERE company_id = ?",
    )
    .all(companyId)
    .map((row) => ({
      id: Number(row.id),
      atsId: String(row.ats_id),
      title: String(row.title),
      url: String(row.url),
      goneAt: row.gone_at === null ? null : String(row.gone_at),
      filterVerdict:
        row.filter_verdict === "reject" || row.filter_verdict === "pass"
          ? row.filter_verdict
          : null,
    }));
}

/**
 * Stores an offer seen now with its hard-filter result: inserts it, or refreshes its fields and
 * verdict, sets last-seen and reopens it.
 */
export function upsertOffer(
  db: DatabaseSync,
  companyId: number,
  offer: Offer,
  now: string,
  filter: FilterResult,
): void {
  db.prepare(
    `INSERT INTO offers (company_id, ats, ats_id, title, department, team, employment_type,
       workplace_type, is_remote, locations, url, published_at, compensation, description,
       first_seen_at, last_seen_at, filter_verdict, filter_reasons, filtered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (ats, ats_id) DO UPDATE SET
       title = excluded.title, department = excluded.department, team = excluded.team,
       employment_type = excluded.employment_type, workplace_type = excluded.workplace_type,
       is_remote = excluded.is_remote, locations = excluded.locations, url = excluded.url,
       published_at = excluded.published_at, compensation = excluded.compensation,
       description = excluded.description, last_seen_at = excluded.last_seen_at, gone_at = NULL,
       filter_verdict = excluded.filter_verdict, filter_reasons = excluded.filter_reasons,
       filtered_at = excluded.filtered_at`,
  ).run(
    companyId,
    offer.ats,
    offer.atsId,
    offer.title,
    offer.department,
    offer.team,
    offer.employmentType,
    offer.workplaceType,
    offer.isRemote === null ? null : Number(offer.isRemote),
    JSON.stringify(offer.locations),
    offer.url,
    offer.publishedAt,
    offer.compensation,
    offer.description,
    now,
    now,
    filter.verdict,
    JSON.stringify(filter.reasons),
    now,
  );
}

export function markOfferGone(db: DatabaseSync, offerId: number, now: string): void {
  db.prepare("UPDATE offers SET gone_at = ? WHERE id = ?").run(now, offerId);
}

/** Stores an offer's score, replacing any previous one. */
export function upsertScore(
  db: DatabaseSync,
  offerId: number,
  score: Score,
  meta: { inputHash: string; model: string; scoredAt: string },
): void {
  db.prepare(
    `INSERT INTO scores (offer_id, ratings, disqualifiers, disqualified, input_hash, model, scored_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (offer_id) DO UPDATE SET
       ratings = excluded.ratings, disqualifiers = excluded.disqualifiers,
       disqualified = excluded.disqualified, input_hash = excluded.input_hash,
       model = excluded.model, scored_at = excluded.scored_at`,
  ).run(
    offerId,
    JSON.stringify(score.ratings),
    JSON.stringify(score.disqualifiers),
    Number(score.disqualifiers.length > 0),
    meta.inputHash,
    meta.model,
    meta.scoredAt,
  );
}

export interface ScoreCandidate {
  id: number;
  companyName: string;
  offer: Offer;
}

/**
 * Open offers with verdict `pass` that have no score or a score whose input hash differs from
 * `hash(offer)`, newest first-seen first. With `hash` null, only the unscored ones.
 */
export function scoreCandidates(
  db: DatabaseSync,
  hash: ((offer: Offer) => string) | null,
): ScoreCandidate[] {
  return db
    .prepare(
      `SELECT o.*, c.name AS company_name, s.input_hash FROM offers o
       JOIN companies c ON c.id = o.company_id
       LEFT JOIN scores s ON s.offer_id = o.id
       WHERE o.gone_at IS NULL AND o.filter_verdict = 'pass'
       ORDER BY o.first_seen_at DESC, o.id DESC`,
    )
    .all()
    .map((row) => ({
      id: Number(row.id),
      companyName: String(row.company_name),
      storedHash: nullable(row.input_hash),
      offer: {
        ats: String(row.ats),
        atsId: String(row.ats_id),
        title: String(row.title),
        department: nullable(row.department),
        team: nullable(row.team),
        employmentType: nullable(row.employment_type),
        workplaceType: nullable(row.workplace_type),
        isRemote: row.is_remote === null ? null : Boolean(row.is_remote),
        locations: JSON.parse(String(row.locations)) as string[],
        url: String(row.url),
        publishedAt: nullable(row.published_at),
        compensation: nullable(row.compensation),
        description: nullable(row.description),
      },
    }))
    .filter(
      (row) => row.storedHash === null || (hash !== null && row.storedHash !== hash(row.offer)),
    )
    .map(({ id, companyName, offer }) => ({ id, companyName, offer }));
}

/** The stored ratings and disqualified flag of an offer, or undefined when it has no score. */
export function storedScore(
  db: DatabaseSync,
  ats: string,
  atsId: string,
): { ratings: Record<string, number>; disqualified: boolean } | undefined {
  const row = db
    .prepare(
      `SELECT s.ratings, s.disqualified FROM scores s JOIN offers o ON o.id = s.offer_id
       WHERE o.ats = ? AND o.ats_id = ?`,
    )
    .get(ats, atsId);
  if (row === undefined) return undefined;
  const ratings = JSON.parse(String(row.ratings)) as Record<string, { rating: number }>;
  return {
    ratings: Object.fromEntries(
      Object.entries(ratings).map(([criterion, entry]) => [criterion, entry.rating]),
    ),
    disqualified: row.disqualified === 1,
  };
}

/** Records the start of a scan; returns its id for `finishScan`. */
export function startScan(db: DatabaseSync, startedAt: string, fixtures: boolean): number {
  const row = db
    .prepare("INSERT INTO scans (started_at, fixtures) VALUES (?, ?) RETURNING id")
    .get(startedAt, Number(fixtures));
  return Number(row?.id);
}

export function finishScan(
  db: DatabaseSync,
  scanId: number,
  finishedAt: string,
  exitCode: number,
): void {
  db.prepare("UPDATE scans SET finished_at = ?, exit_code = ? WHERE id = ?").run(
    finishedAt,
    exitCode,
    scanId,
  );
}

/** The user's statuses for an offer, in the order the forms offer them. */
export const STATUSES = ["new", "interesting", "applied", "rejected"] as const;

/** The user's judgement of an offer; `new` until they save one. */
export type OfferStatus = (typeof STATUSES)[number];

/** True when `value` is one of `STATUSES`. */
export function isStatus(value: unknown): value is OfferStatus {
  return (STATUSES as readonly unknown[]).includes(value);
}

/** One stored reason of the hard filter: a rule that rejected the offer or lacked data. */
export interface FilterReason {
  rule: string;
  outcome: "reject" | "unknown";
  detail: string;
}

export interface OfferListRow {
  id: number;
  companyId: number;
  companyName: string;
  title: string;
  ats: string;
  /** The stored JSON text. */
  locations: string;
  compensation: string | null;
  url: string;
  firstSeenAt: string;
  goneAt: string | null;
  /** The hard filter's stored verdict, or null for an offer it never checked. */
  verdict: "pass" | "reject" | null;
  /** The stored reasons; empty when none or when the stored value is malformed. */
  filterReasons: FilterReason[];
  /** The stored ratings and disqualifier names, or null when unscored. */
  score: { ratings: Record<string, number>; disqualifiers: string[] } | null;
  status: OfferStatus;
  /** Empty when the user wrote none. */
  note: string;
  /** When the user last saved status and note, or null when never. */
  trackingUpdatedAt: string | null;
}

export interface OfferDetail extends Omit<OfferListRow, "score"> {
  score: (Score & { scoredAt: string }) | null;
  department: string | null;
  team: string | null;
  employmentType: string | null;
  workplaceType: string | null;
  publishedAt: string | null;
  description: string | null;
  lastSeenAt: string;
  /** When the verdict was computed, or null when there is none. */
  filteredAt: string | null;
}

function nullable(value: string | number | bigint | Uint8Array | null | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** The score and tracking columns joined to `offers o`. */
const OFFER_JOINS = {
  columns: `s.ratings, s.disqualifiers, s.scored_at, COALESCE(t.status, 'new') AS status,
    COALESCE(t.note, '') AS note, t.updated_at AS tracking_updated_at`,
  join: `LEFT JOIN scores s ON s.offer_id = o.id LEFT JOIN offer_tracking t ON t.offer_id = o.id`,
};

function isFilterReason(value: unknown): value is FilterReason {
  if (typeof value !== "object" || value === null) return false;
  const { rule, outcome, detail } = value as Record<string, unknown>;
  return (
    typeof rule === "string" &&
    (outcome === "reject" || outcome === "unknown") &&
    typeof detail === "string"
  );
}

/**
 * The verdict and reasons of an `offers` row. The column only guarantees valid JSON, so anything
 * that is not a list of reasons reads as an empty list.
 */
function parseVerdict(
  row: Record<string, unknown>,
): Pick<OfferListRow, "verdict" | "filterReasons"> {
  const { filter_verdict: verdict, filter_reasons: reasons } = row;
  let parsed: unknown = [];
  if (typeof reasons === "string") {
    try {
      parsed = JSON.parse(reasons);
    } catch {
      parsed = [];
    }
  }
  return {
    verdict: verdict === "pass" || verdict === "reject" ? verdict : null,
    filterReasons: Array.isArray(parsed) && parsed.every(isFilterReason) ? parsed : [],
  };
}

/** The status, note and save time of a row joined with `OFFER_JOINS`. */
function parseTracking(
  row: Record<string, unknown>,
): Pick<OfferListRow, "status" | "note" | "trackingUpdatedAt"> {
  const { status, note, tracking_updated_at: updatedAt } = row;
  return {
    status: isStatus(status) ? status : "new",
    note: String(note),
    trackingUpdatedAt: typeof updatedAt === "string" ? updatedAt : null,
  };
}

/**
 * Every offer, open or gone, with its company name, score and tracking; filtering is the caller's
 * job.
 */
export function listOffers(db: DatabaseSync): OfferListRow[] {
  const { columns, join } = OFFER_JOINS;
  return db
    .prepare(
      `SELECT o.id, o.company_id, c.name AS company_name, o.title, o.ats, o.locations,
         o.compensation, o.url, o.first_seen_at, o.gone_at, o.filter_verdict, o.filter_reasons,
         ${columns}
       FROM offers o JOIN companies c ON c.id = o.company_id ${join}`,
    )
    .all()
    .map((row) => ({
      id: Number(row.id),
      companyId: Number(row.company_id),
      companyName: String(row.company_name),
      title: String(row.title),
      ats: String(row.ats),
      locations: String(row.locations),
      compensation: nullable(row.compensation),
      url: String(row.url),
      firstSeenAt: String(row.first_seen_at),
      goneAt: nullable(row.gone_at),
      ...parseVerdict(row),
      score: summary(parseStoredScore(row)),
      ...parseTracking(row),
    }));
}

/** The stored score of a joined row, or null when the offer has none. */
function parseStoredScore(row: Record<string, unknown>): OfferDetail["score"] {
  const { ratings, disqualifiers, scored_at: scoredAt } = row;
  if (typeof ratings !== "string" || typeof disqualifiers !== "string") return null;
  return {
    ratings: JSON.parse(ratings) as Score["ratings"],
    disqualifiers: JSON.parse(disqualifiers) as Score["disqualifiers"],
    scoredAt: String(scoredAt),
  };
}

function summary(score: OfferDetail["score"]): OfferListRow["score"] {
  if (score === null) return null;
  return {
    ratings: Object.fromEntries(
      Object.entries(score.ratings).map(([criterion, entry]) => [criterion, entry.rating]),
    ),
    disqualifiers: score.disqualifiers.map((entry) => entry.name),
  };
}

/** One offer with all its stored fields, company name, score and tracking, or undefined. */
export function getOffer(db: DatabaseSync, id: number): OfferDetail | undefined {
  const { columns, join } = OFFER_JOINS;
  const row = db
    .prepare(
      `SELECT o.*, c.name AS company_name, ${columns} FROM offers o
       JOIN companies c ON c.id = o.company_id ${join} WHERE o.id = ?`,
    )
    .get(id);
  if (row === undefined) return undefined;
  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    companyName: String(row.company_name),
    title: String(row.title),
    ats: String(row.ats),
    department: nullable(row.department),
    team: nullable(row.team),
    employmentType: nullable(row.employment_type),
    workplaceType: nullable(row.workplace_type),
    locations: String(row.locations),
    url: String(row.url),
    publishedAt: nullable(row.published_at),
    compensation: nullable(row.compensation),
    description: nullable(row.description),
    firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at),
    goneAt: nullable(row.gone_at),
    ...parseVerdict(row),
    filteredAt: nullable(row.filtered_at),
    score: parseStoredScore(row),
    ...parseTracking(row),
  };
}

/** Saves the user's status and note for the offer, replacing any earlier ones. */
export function setOfferTracking(
  db: DatabaseSync,
  offerId: number,
  tracking: { status: OfferStatus; note: string },
  now: string,
): void {
  db.prepare(
    `INSERT INTO offer_tracking (offer_id, status, note, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (offer_id) DO UPDATE SET
       status = excluded.status, note = excluded.note, updated_at = excluded.updated_at`,
  ).run(offerId, tracking.status, tracking.note, now);
}

export function listCompanies(db: DatabaseSync): { id: number; name: string }[] {
  return db
    .prepare("SELECT id, name FROM companies ORDER BY name, id")
    .all()
    .map((row) => ({ id: Number(row.id), name: String(row.name) }));
}

/** The `started_at` of the newest scan, finished or not; undefined when none ran. */
export function lastScan(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT started_at FROM scans ORDER BY id DESC LIMIT 1").get();
  return row === undefined ? undefined : String(row.started_at);
}

/** A stored dossier: the validated answers and what they were made from. */
export interface StoredDossier {
  /** The file name under `<dataDir>/companies/`. */
  file: string;
  findings: Findings;
  findingsHash: string;
  findingsAt: string;
  prosCons: ProsCons;
  prosConsHash: string;
  prosConsAt: string;
  model: string;
}

/** A company as research sees it: identity, stored dossier and its matching offers' ratings. */
export interface ResearchCompanyRow {
  companyId: number;
  name: string;
  ats: string;
  slug: string;
  dossier: StoredDossier | null;
  /** The ratings of each open `pass` offer scored without a disqualifier. */
  ratings: Record<string, number>[];
}

export interface ResearchQueueEntry extends ResearchCompanyRow {
  reason: "offer" | "requested";
  queuedAt: string;
  attempts: number;
  lastError: string | null;
  lastAttemptAt: string | null;
}

function storedDossier(db: DatabaseSync, companyId: number): StoredDossier | null {
  const row = db.prepare("SELECT * FROM dossiers WHERE company_id = ?").get(companyId);
  if (row === undefined) return null;
  return {
    file: String(row.file),
    findings: JSON.parse(String(row.findings)) as Findings,
    findingsHash: String(row.findings_hash),
    findingsAt: String(row.findings_at),
    prosCons: JSON.parse(String(row.pros_cons)) as ProsCons,
    prosConsHash: String(row.pros_cons_hash),
    prosConsAt: String(row.pros_cons_at),
    model: String(row.model),
  };
}

/** The ratings of the company's matching offers: open, verdict `pass`, scored, no disqualifier. */
function matchingRatings(db: DatabaseSync, companyId: number): Record<string, number>[] {
  return db
    .prepare(
      `SELECT s.ratings FROM offers o JOIN scores s ON s.offer_id = o.id
       WHERE o.company_id = ? AND o.gone_at IS NULL AND o.filter_verdict = 'pass'
         AND s.disqualified = 0
       ORDER BY o.id`,
    )
    .all(companyId)
    .map((row) => {
      const ratings = JSON.parse(String(row.ratings)) as Record<string, { rating: number }>;
      return Object.fromEntries(
        Object.entries(ratings).map(([criterion, entry]) => [criterion, entry.rating]),
      );
    });
}

function researchCompany(db: DatabaseSync, row: Record<string, unknown>): ResearchCompanyRow {
  const companyId = Number(row.id);
  return {
    companyId,
    name: String(row.name),
    ats: String(row.ats),
    slug: String(row.ats_slug),
    dossier: storedDossier(db, companyId),
    ratings: matchingRatings(db, companyId),
  };
}

/** Companies with at least one matching offer (open, `pass`, scored, no disqualifier), by id. */
export function researchCandidates(db: DatabaseSync): ResearchCompanyRow[] {
  return db
    .prepare(
      `SELECT c.id, c.name, c.ats, c.ats_slug FROM companies c
       WHERE EXISTS (
         SELECT 1 FROM offers o JOIN scores s ON s.offer_id = o.id
         WHERE o.company_id = c.id AND o.gone_at IS NULL AND o.filter_verdict = 'pass'
           AND s.disqualified = 0)
       ORDER BY c.id`,
    )
    .all()
    .map((row) => researchCompany(db, row));
}

/** Puts the company on the research queue; a company already queued keeps its entry. */
export function enqueueResearch(
  db: DatabaseSync,
  companyId: number,
  reason: ResearchQueueEntry["reason"],
  now: string,
): void {
  db.prepare(
    `INSERT INTO research_queue (company_id, reason, queued_at) VALUES (?, ?, ?)
     ON CONFLICT (company_id) DO NOTHING`,
  ).run(companyId, reason, now);
}

/**
 * Queues the company as requested by the user: inserts a requested entry, or turns an `offer`
 * entry into one queued now (attempts and last error kept); a requested entry stays as it is.
 */
export function requestResearch(db: DatabaseSync, companyId: number, now: string): void {
  db.prepare(
    `INSERT INTO research_queue (company_id, reason, queued_at) VALUES (?, 'requested', ?)
     ON CONFLICT (company_id) DO UPDATE SET reason = 'requested', queued_at = excluded.queued_at
       WHERE research_queue.reason = 'offer'`,
  ).run(companyId, now);
}

/** Removes the company's queue entry when it came from a matching offer; requested ones stay. */
export function dropResearch(db: DatabaseSync, companyId: number): void {
  db.prepare("DELETE FROM research_queue WHERE company_id = ? AND reason = 'offer'").run(companyId);
}

/** Every queued company with its entry, stored dossier and matching offers' ratings, by id. */
export function researchQueue(db: DatabaseSync): ResearchQueueEntry[] {
  return db
    .prepare(
      `SELECT c.id, c.name, c.ats, c.ats_slug, q.reason, q.queued_at, q.attempts, q.last_error,
         q.last_attempt_at
       FROM research_queue q JOIN companies c ON c.id = q.company_id
       ORDER BY c.id`,
    )
    .all()
    .map((row) => ({
      ...researchCompany(db, row),
      reason: row.reason === "requested" ? "requested" : "offer",
      queuedAt: String(row.queued_at),
      attempts: Number(row.attempts),
      lastError: nullable(row.last_error),
      lastAttemptAt: nullable(row.last_attempt_at),
    }));
}

/** Counts a failed research attempt on the queued company and keeps the reason. */
export function recordResearchFailure(
  db: DatabaseSync,
  companyId: number,
  reason: string,
  now: string,
): void {
  db.prepare(
    `UPDATE research_queue SET attempts = attempts + 1, last_error = ?, last_attempt_at = ?
     WHERE company_id = ?`,
  ).run(reason, now, companyId);
}

/** Stores the company's dossier, replacing any previous one, and takes it off the queue. */
export function storeDossier(db: DatabaseSync, companyId: number, dossier: StoredDossier): void {
  inTransaction(db, () => {
    db.prepare(
      `INSERT INTO dossiers (company_id, file, findings, findings_hash, findings_at, pros_cons,
         pros_cons_hash, pros_cons_at, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (company_id) DO UPDATE SET
         file = excluded.file, findings = excluded.findings,
         findings_hash = excluded.findings_hash, findings_at = excluded.findings_at,
         pros_cons = excluded.pros_cons, pros_cons_hash = excluded.pros_cons_hash,
         pros_cons_at = excluded.pros_cons_at, model = excluded.model`,
    ).run(
      companyId,
      dossier.file,
      JSON.stringify(dossier.findings),
      dossier.findingsHash,
      dossier.findingsAt,
      JSON.stringify(dossier.prosCons),
      dossier.prosConsHash,
      dossier.prosConsAt,
      dossier.model,
    );
    db.prepare("DELETE FROM research_queue WHERE company_id = ?").run(companyId);
  });
}

/** The company whose dossier uses `file`, or undefined when no dossier does. */
export function dossierOwner(
  db: DatabaseSync,
  file: string,
): { companyId: number; name: string } | undefined {
  const row = db
    .prepare(
      "SELECT c.id, c.name FROM dossiers d JOIN companies c ON c.id = d.company_id WHERE d.file = ?",
    )
    .get(file);
  return row === undefined ? undefined : { companyId: Number(row.id), name: String(row.name) };
}

export interface CompanyRow {
  id: number;
  name: string;
  ats: string;
  slug: string;
}

/** One company, or undefined. */
export function getCompany(db: DatabaseSync, id: number): CompanyRow | undefined {
  const row = db.prepare("SELECT id, name, ats, ats_slug FROM companies WHERE id = ?").get(id);
  if (row === undefined) return undefined;
  return {
    id: Number(row.id),
    name: String(row.name),
    ats: String(row.ats),
    slug: String(row.ats_slug),
  };
}

/** The company's open offers that pass the hard filter, by title. */
export function companyOffers(
  db: DatabaseSync,
  companyId: number,
): { id: number; title: string }[] {
  return db
    .prepare(
      `SELECT id, title FROM offers
       WHERE company_id = ? AND gone_at IS NULL AND filter_verdict = 'pass'
       ORDER BY title, id`,
    )
    .all(companyId)
    .map((row) => ({ id: Number(row.id), title: String(row.title) }));
}

export interface CompanyResearch {
  /** The stored dossier, or null when the company was never researched. */
  dossier: StoredDossier | null;
  /** The queue entry, or null when the company is not queued. */
  queue: Omit<ResearchQueueEntry, keyof ResearchCompanyRow> | null;
}

/** The company's dossier and queue entry. */
export function companyResearch(db: DatabaseSync, companyId: number): CompanyResearch {
  const row = db.prepare("SELECT * FROM research_queue WHERE company_id = ?").get(companyId);
  return {
    dossier: storedDossier(db, companyId),
    queue:
      row === undefined
        ? null
        : {
            reason: row.reason === "requested" ? "requested" : "offer",
            queuedAt: String(row.queued_at),
            attempts: Number(row.attempts),
            lastError: nullable(row.last_error),
            lastAttemptAt: nullable(row.last_attempt_at),
          },
  };
}

/** A discovered company as found on the sources this scan. */
export interface DiscoveredName {
  /** `companyKey(name)`, never empty. */
  key: string;
  name: string;
  sources: readonly SourceName[];
  link: string | null;
}

/** A pending discovered company to verify. */
export interface DiscoveryCandidate extends DiscoveredName {
  id: number;
  sources: SourceName[];
}

/**
 * Stores a name found on the sources: inserts it as pending, or, when its key is known, only adds
 * the new sources, sets last-seen and fills a missing link. Returns whether it was new.
 */
export function upsertDiscovered(db: DatabaseSync, company: DiscoveredName, now: string): boolean {
  const row = db
    .prepare("SELECT id, sources FROM discovered_companies WHERE name_key = ?")
    .get(company.key);
  if (row === undefined) {
    db.prepare(
      `INSERT INTO discovered_companies (name, name_key, sources, link, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(company.name, company.key, JSON.stringify(company.sources), company.link, now, now);
    return true;
  }
  const sources = JSON.parse(String(row.sources)) as SourceName[];
  const merged = [...sources, ...company.sources.filter((source) => !sources.includes(source))];
  db.prepare(
    `UPDATE discovered_companies SET sources = ?, last_seen_at = ?, link = COALESCE(link, ?)
     WHERE id = ?`,
  ).run(JSON.stringify(merged), now, company.link, Number(row.id));
  return false;
}

/**
 * Pending companies to verify, leaving out the keys in `skip`: fewest failed verifications first,
 * then earliest found.
 */
export function discoveryCandidates(
  db: DatabaseSync,
  limit: number,
  skip: readonly string[] = [],
): DiscoveryCandidate[] {
  return db
    .prepare(
      `SELECT id, name_key, name, sources, link FROM discovered_companies
       WHERE status = 'pending' AND name_key NOT IN (SELECT value FROM json_each(?))
       ORDER BY verify_failures, first_seen_at, id
       LIMIT ?`,
    )
    .all(JSON.stringify(skip), limit)
    .map((row) => ({
      id: Number(row.id),
      key: String(row.name_key),
      name: String(row.name),
      sources: JSON.parse(String(row.sources)) as SourceName[],
      link: nullable(row.link),
    }));
}

/** Pending companies, leaving out the keys in `skip`. */
export function countUnverified(db: DatabaseSync, skip: readonly string[] = []): number {
  return Number(
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM discovered_companies
         WHERE status = 'pending' AND name_key NOT IN (SELECT value FROM json_each(?))`,
      )
      .get(JSON.stringify(skip))?.n,
  );
}

/**
 * Stores a schema-valid answer with the outcome it led to. `reason` is the answer's own reason,
 * or the board check's when that decided the outcome. Only a pending company is changed.
 */
export function recordVerification(
  db: DatabaseSync,
  id: number,
  verification: Verification,
  result: {
    status: "watched" | "manual" | "blocked" | "not_eligible";
    reason: string;
    model: string;
    verifiedAt: string;
  },
): void {
  db.prepare(
    `UPDATE discovered_companies SET status = ?, kind = ?, summary = ?, hires_in_country = ?,
       ats = ?, ats_slug = ?, careers_url = ?, reason = ?, model = ?, verified_at = ?
     WHERE id = ? AND status = 'pending'`,
  ).run(
    result.status,
    verification.kind,
    verification.summary,
    verification.hiresInCountry,
    verification.ats,
    verification.atsSlug,
    verification.careersUrl,
    result.reason,
    result.model,
    result.verifiedAt,
    id,
  );
}

/** Counts one failed verification; the company stays pending. */
export function recordVerificationFailure(db: DatabaseSync, id: number): void {
  db.prepare(
    "UPDATE discovered_companies SET verify_failures = verify_failures + 1 WHERE id = ?",
  ).run(id);
}

/** Watched discovered companies, as watchlist entries, in the order they were found. */
export function watchedDiscovered(db: DatabaseSync): WatchlistEntry[] {
  return db
    .prepare(
      `SELECT name, ats, ats_slug FROM discovered_companies
       WHERE status = 'watched' ORDER BY first_seen_at, id`,
    )
    .all()
    .map((row) => ({
      name: String(row.name),
      ats: String(row.ats) as WatchlistEntry["ats"],
      slug: String(row.ats_slug),
    }));
}
