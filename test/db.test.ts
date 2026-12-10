import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync as Sqlite } from "node:sqlite";
import type { Offer } from "../src/ats/types.ts";
import type { FilterResult } from "../src/filter.ts";
import {
  companyOffers,
  companyResearch,
  countUnverified,
  discoveryCandidates,
  dossierOwner,
  dropResearch,
  enqueueResearch,
  finishScan,
  getCompany,
  getOffer,
  inTransaction,
  lastScan,
  listCompanies,
  listOffers,
  markOfferGone,
  openDb,
  openExistingDb,
  recordResearchFailure,
  recordVerification,
  recordVerificationFailure,
  requestResearch,
  researchCandidates,
  researchQueue,
  scoreCandidates,
  setOfferTracking,
  startScan,
  storeDossier,
  storedOffers,
  storedScore,
  upsertCompany,
  upsertDiscovered,
  upsertOffer,
  upsertScore,
  watchedDiscovered,
} from "../src/db.ts";
import type { Findings } from "../src/prompts/research.ts";
import { FIXED_SECTIONS } from "../src/sections.ts";
import type { Score } from "../src/prompts/score.ts";
import type { Verification } from "../src/prompts/verify.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The number of migrations in `src/db.ts`. */
const CURRENT_VERSION = 6;

const PASS: FilterResult = { verdict: "pass", reasons: [] };
const NOW = "2026-12-03T10:00:00.000Z";

function insertCompany(db: DatabaseSync, slug: string): number {
  const row = db
    .prepare(
      "INSERT INTO companies (name, ats, ats_slug, created_at) VALUES (?, 'ashby', ?, ?) RETURNING id",
    )
    .get(slug, slug, NOW);
  return Number(row?.id);
}

/** Recreates the state before the discovery migration (6). */
function dropDiscoveryTable(db: DatabaseSync): void {
  db.exec("DROP TABLE discovered_companies");
}

/** Recreates the state before the tracking migration (5), dropping later tables too. */
function dropTrackingTable(db: DatabaseSync): void {
  dropDiscoveryTable(db);
  db.exec("DROP TABLE offer_tracking");
}

/** Recreates the state before the research migration (4), dropping later tables too. */
function dropResearchTables(db: DatabaseSync): void {
  dropTrackingTable(db);
  db.exec("DROP TABLE research_queue");
  db.exec("DROP TABLE dossiers");
}

function insertOffer(db: DatabaseSync, companyId: number, atsId: string): void {
  db.prepare(
    `INSERT INTO offers (company_id, ats, ats_id, title, locations, url, first_seen_at, last_seen_at)
     VALUES (?, 'ashby', ?, 'Backend Engineer', '[]', 'https://jobs.ashbyhq.com/acme/1', ?, ?)`,
  ).run(companyId, atsId, NOW, NOW);
}

test("openDb creates the data directory and jobs.db with the schema", () => {
  const dataDir = path.join(dir, "nested", "data");

  const db = openDb(dataDir);
  try {
    assert.ok(fs.existsSync(path.join(dataDir, "jobs.db")));
    const names = db
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => `${String(row.type)}:${String(row.name)}`);
    assert.deepEqual(names, [
      "table:companies",
      "table:discovered_companies",
      "trigger:discovered_companies_blocked_stays_blocked",
      "index:discovered_companies_status",
      "table:dossiers",
      "table:offer_tracking",
      "table:offers",
      "index:offers_company",
      "table:research_queue",
      "table:scans",
      "table:scores",
    ]);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
  } finally {
    db.close();
  }
});

test("openDb waits up to 5 s for a lock held by another connection", () => {
  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
  } finally {
    db.close();
  }
});

test("reopening keeps the data and does not re-run the migration", () => {
  const first = openDb(dir);
  insertCompany(first, "n8n");
  first.close();

  const second = openDb(dir);
  try {
    assert.equal(second.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 1);
    assert.equal(second.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
  } finally {
    second.close();
  }
});

test("the same (ats, ats_id) cannot be stored twice", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    insertOffer(db, companyId, "job-1");

    assert.throws(() => {
      insertOffer(db, companyId, "job-1");
    }, /UNIQUE constraint failed: offers\.ats, offers\.ats_id/);
  } finally {
    db.close();
  }
});

test("the same (ats, ats_slug) company cannot be stored twice", () => {
  const db = openDb(dir);
  try {
    insertCompany(db, "n8n");

    assert.throws(() => insertCompany(db, "n8n"), /UNIQUE constraint failed/);
  } finally {
    db.close();
  }
});

const isRoot = process.getuid?.() === 0;

test(
  "a data directory that cannot be created fails with an error naming the path",
  { skip: isRoot && "root ignores directory permissions" },
  () => {
    fs.chmodSync(dir, 0o500);
    const dataDir = path.join(dir, "data");

    assert.throws(
      () => openDb(dataDir),
      (error: Error) => {
        assert.ok(error.message.includes(dataDir), error.message);
        assert.match(error.message, /cannot be created or written/);
        return true;
      },
    );
  },
);

test(
  "an existing data directory that cannot be written fails with an error naming the path",
  { skip: isRoot && "root ignores directory permissions" },
  () => {
    fs.chmodSync(dir, 0o500);

    assert.throws(
      () => openDb(dir),
      (error: Error) => {
        assert.ok(error.message.includes(dir), error.message);
        assert.match(error.message, /cannot be created or written/);
        return true;
      },
    );
    assert.equal(fs.existsSync(path.join(dir, "jobs.db")), false);
  },
);

test("an offer cannot reference a company that does not exist", () => {
  const db = openDb(dir);
  try {
    assert.throws(() => {
      insertOffer(db, 999, "job-1");
    }, /FOREIGN KEY constraint failed/);
  } finally {
    db.close();
  }
});

test("inTransaction rethrows the original error when the transaction has already ended", () => {
  const db = openDb(dir);
  try {
    assert.throws(
      () =>
        inTransaction(db, () => {
          db.exec("ROLLBACK");
          throw new Error("original failure");
        }),
      /original failure/,
    );
    assert.equal(db.isTransaction, false);
  } finally {
    db.close();
  }
});

test("inTransaction rolls back the writes when fn throws", () => {
  const db = openDb(dir);
  try {
    assert.throws(() =>
      inTransaction(db, () => {
        insertCompany(db, "n8n");
        throw new Error("boom");
      }),
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 0);
    assert.equal(db.isTransaction, false);
  } finally {
    db.close();
  }
});

test("a jobs.db that cannot be opened fails with an error naming its path", () => {
  const dbPath = path.join(dir, "jobs.db");
  fs.mkdirSync(dbPath);

  assert.throws(
    () => openDb(dir),
    (error: Error) => {
      assert.ok(error.message.startsWith(`Database ${dbPath} cannot be opened: `), error.message);
      return true;
    },
  );
});

const FILTER_COLUMNS = ["filter_verdict", "filter_reasons", "filtered_at"];

const columns = (db: DatabaseSync) =>
  db
    .prepare("PRAGMA table_info(offers)")
    .all()
    .map((row) => String(row.name));

test("a fresh database is at the current version with the three filter columns", () => {
  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
    for (const column of FILTER_COLUMNS) assert.ok(columns(db).includes(column), column);
  } finally {
    db.close();
  }
});

test("a database left at version 1 is migrated to the latest version and keeps its offer with a NULL verdict", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  // Recreate the state before migration 2: no filter columns, user_version 1.
  dropResearchTables(first);
  first.exec("DROP TABLE scores");
  for (const column of FILTER_COLUMNS) first.exec(`ALTER TABLE offers DROP COLUMN ${column}`);
  first.exec("PRAGMA user_version = 1");
  assert.deepEqual(
    columns(first).filter((column) => FILTER_COLUMNS.includes(column)),
    [],
  );
  first.close();

  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
    for (const column of FILTER_COLUMNS) assert.ok(columns(db).includes(column), column);
    const row = db
      .prepare("SELECT ats_id, filter_verdict, filter_reasons, filtered_at FROM offers")
      .get();
    assert.deepEqual(
      { ...row },
      { ats_id: "job-1", filter_verdict: null, filter_reasons: null, filtered_at: null },
    );
  } finally {
    db.close();
  }
});

test("the database refuses a verdict other than pass or reject and reasons that are not JSON", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    insertOffer(db, companyId, "job-1");

    assert.throws(() => {
      db.exec("UPDATE offers SET filter_verdict = 'maybe'");
    }, /CHECK constraint failed/);
    assert.throws(() => {
      db.exec("UPDATE offers SET filter_reasons = 'not json'");
    }, /CHECK constraint failed/);
    db.exec("UPDATE offers SET filter_verdict = 'reject', filter_reasons = '[]'");
  } finally {
    db.close();
  }
});

const OFFER: Offer = {
  ats: "ashby",
  atsId: "job-1",
  title: "Backend Engineer",
  department: null,
  team: null,
  employmentType: null,
  workplaceType: "Remote",
  isRemote: true,
  locations: ["Poland"],
  url: "https://jobs.ashbyhq.com/acme/1",
  publishedAt: null,
  compensation: null,
  description: null,
};

test("an offer stored with a verdict reads back the same, and a second upsert replaces it", () => {
  const db = openDb(dir);
  try {
    const companyId = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    const reasons = [{ rule: "location", outcome: "reject", detail: "Germany" }] as const;
    upsertOffer(db, companyId, OFFER, NOW, { verdict: "reject", reasons: [...reasons] });

    const [stored] = storedOffers(db, companyId);
    assert.equal(stored?.filterVerdict, "reject");
    const row = db.prepare("SELECT filter_reasons, filtered_at FROM offers").get();
    assert.deepEqual(JSON.parse(String(row?.filter_reasons)), reasons);
    assert.equal(row?.filtered_at, NOW);

    const later = "2026-12-04T10:00:00.000Z";
    upsertOffer(db, companyId, OFFER, later, { verdict: "pass", reasons: [] });

    assert.equal(storedOffers(db, companyId)[0]?.filterVerdict, "pass");
    const after = db.prepare("SELECT filter_reasons, filtered_at FROM offers").get();
    assert.deepEqual({ ...after }, { filter_reasons: "[]", filtered_at: later });
  } finally {
    db.close();
  }
});

test("storedOffers returns a NULL verdict as null", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    insertOffer(db, companyId, "job-1");
    assert.equal(storedOffers(db, companyId)[0]?.filterVerdict, null);
  } finally {
    db.close();
  }
});

test("openExistingDb on a missing file throws naming the path and creates nothing", () => {
  const dataDir = path.join(dir, "missing", "data");

  assert.throws(() => openExistingDb(dataDir), new RegExp(path.join(dataDir, "jobs.db")));
  assert.equal(fs.existsSync(path.join(dir, "missing")), false);

  assert.throws(() => openExistingDb(dir), new RegExp(path.join(dir, "jobs.db")));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("openExistingDb on a version 0 file throws naming the path and leaves it as it was", () => {
  const file = path.join(dir, "jobs.db");
  new Sqlite(file).close();
  const before = fs.readFileSync(file);

  assert.throws(() => openExistingDb(dir), new RegExp(file));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ["jobs.db"]);
});

for (const version of [2, 4] as const) {
  test(`openExistingDb migrates a version-${String(version)} database to the current version and keeps its rows`, () => {
    const first = openDb(dir);
    const companyId = insertCompany(first, "n8n");
    insertOffer(first, companyId, "job-1");
    if (version === 2) {
      dropResearchTables(first);
      first.exec("DROP TABLE scores");
    } else {
      dropTrackingTable(first);
    }
    first.exec(`PRAGMA user_version = ${String(version)}`);
    first.close();

    const db = openExistingDb(dir);
    try {
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offers").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offer_tracking").get()?.n, 0);
      assert.equal(listOffers(db)[0]?.status, "new");
    } finally {
      db.close();
    }
  });
}

test("openExistingDb opens read-write with foreign keys and a 5 s busy timeout", () => {
  openDb(dir).close();

  const db = openExistingDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.equal(db.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
    insertCompany(db, "acme");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 1);
  } finally {
    db.close();
  }
});

test("openExistingDb leaves a database newer than this code unchanged", () => {
  openDb(dir).close();
  const file = path.join(dir, "jobs.db");
  const newer = new Sqlite(file);
  newer.exec(`PRAGMA user_version = ${String(CURRENT_VERSION + 1)}`);
  newer.close();
  const before = fs.readFileSync(file);

  const db = openExistingDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION + 1);
  } finally {
    db.close();
  }
  assert.deepEqual(fs.readFileSync(file), before);
});

function offer(atsId: string, overrides: Partial<Offer> = {}): Offer {
  return {
    ats: "ashby",
    atsId,
    title: `Title ${atsId}`,
    department: "Engineering",
    team: "Platform",
    employmentType: "FullTime",
    workplaceType: "Remote",
    isRemote: true,
    locations: ["Poland", "Germany"],
    url: `https://jobs.ashbyhq.com/acme/${atsId}`,
    publishedAt: "2026-11-01",
    compensation: "100k PLN",
    description: "Line one\nLine two",
    ...overrides,
  };
}

test("listOffers returns open and gone offers with company names", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(db, acme, offer("a"), NOW, PASS);
    upsertOffer(db, acme, offer("b"), NOW, PASS);
    markOfferGone(
      db,
      Number(db.prepare("SELECT id FROM offers WHERE ats_id = 'b'").get()?.id),
      NOW,
    );

    const rows = listOffers(db).sort((x, y) => x.title.localeCompare(y.title));

    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      id: rows[0]?.id,
      companyId: acme,
      companyName: "Acme",
      title: "Title a",
      ats: "ashby",
      locations: '["Poland","Germany"]',
      compensation: "100k PLN",
      url: "https://jobs.ashbyhq.com/acme/a",
      firstSeenAt: NOW,
      goneAt: null,
      verdict: "pass",
      filterReasons: [],
      score: null,
      status: "new",
      note: "",
      trackingUpdatedAt: null,
    });
    assert.equal(rows[1]?.goneAt, NOW);
  } finally {
    db.close();
  }
});

test("getOffer returns all migration 1 fields, or undefined", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(db, acme, offer("a"), NOW, PASS);
    const id = Number(db.prepare("SELECT id FROM offers").get()?.id);

    assert.deepEqual(getOffer(db, id), {
      id,
      companyId: acme,
      companyName: "Acme",
      title: "Title a",
      ats: "ashby",
      department: "Engineering",
      team: "Platform",
      employmentType: "FullTime",
      workplaceType: "Remote",
      locations: '["Poland","Germany"]',
      url: "https://jobs.ashbyhq.com/acme/a",
      publishedAt: "2026-11-01",
      compensation: "100k PLN",
      description: "Line one\nLine two",
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      goneAt: null,
      verdict: "pass",
      filterReasons: [],
      filteredAt: NOW,
      score: null,
      status: "new",
      note: "",
      trackingUpdatedAt: null,
    });
    assert.equal(getOffer(db, id + 1), undefined);
  } finally {
    db.close();
  }
});

test("getOffer maps null columns to null", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(
      db,
      acme,
      offer("a", {
        department: null,
        team: null,
        employmentType: null,
        workplaceType: null,
        isRemote: null,
        publishedAt: null,
        compensation: null,
        description: null,
      }),
      NOW,
      PASS,
    );
    const id = Number(db.prepare("SELECT id FROM offers").get()?.id);

    const row = getOffer(db, id);
    assert.ok(row);

    assert.equal(row.description, null);
    assert.equal(row.publishedAt, null);
  } finally {
    db.close();
  }
});

test("listOffers and getOffer return the hard filter's verdict, reasons and date", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    const rejected: FilterResult = {
      verdict: "reject",
      reasons: [
        { rule: "remote", outcome: "reject", detail: "Hybrid" },
        { rule: "salary", outcome: "reject", detail: "60000 EUR/year below 70000" },
      ],
    };
    const unknown: FilterResult = {
      verdict: "pass",
      reasons: [{ rule: "salary", outcome: "unknown", detail: "no salary given" }],
    };
    upsertOffer(db, acme, offer("a"), NOW, rejected);
    upsertOffer(db, acme, offer("b"), NOW, unknown);
    insertOffer(db, acme, "c");
    const idOf = (atsId: string) =>
      Number(db.prepare("SELECT id FROM offers WHERE ats_id = ?").get(atsId)?.id);

    const byId = new Map(listOffers(db).map((row) => [row.id, row]));
    const verdicts = (id: number) => {
      const row = byId.get(id);
      return [row?.verdict, row?.filterReasons];
    };
    assert.deepEqual(verdicts(idOf("a")), ["reject", rejected.reasons]);
    assert.deepEqual(verdicts(idOf("b")), ["pass", unknown.reasons]);
    assert.deepEqual(verdicts(idOf("c")), [null, []]);

    const a = getOffer(db, idOf("a"));
    assert.deepEqual(
      [a?.verdict, a?.filterReasons, a?.filteredAt],
      ["reject", rejected.reasons, NOW],
    );
    const c = getOffer(db, idOf("c"));
    assert.deepEqual([c?.verdict, c?.filterReasons, c?.filteredAt], [null, [], null]);
  } finally {
    db.close();
  }
});

test("filter_reasons that are not a list of reasons read back as an empty list", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(db, acme, offer("a"), NOW, { verdict: "reject", reasons: [] });
    const id = Number(db.prepare("SELECT id FROM offers").get()?.id);
    for (const stored of [
      '{"x":1}',
      "null",
      '"salary"',
      "[1]",
      '[{"rule":"salary","outcome":"reject"}]',
      '[{"rule":"salary","outcome":"reject","detail":5}]',
      '[{"rule":"salary","outcome":"pass","detail":""}]',
      "[null]",
    ]) {
      db.prepare("UPDATE offers SET filter_reasons = ? WHERE id = ?").run(stored, id);
      assert.deepEqual(listOffers(db)[0]?.filterReasons, [], stored);
      assert.deepEqual(getOffer(db, id)?.filterReasons, [], stored);
    }
  } finally {
    db.close();
  }
});

test("listCompanies is ordered by name", () => {
  const db = openDb(dir);
  try {
    const zed = upsertCompany(db, { name: "Zed", ats: "ashby", slug: "zed" }, NOW);
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);

    assert.deepEqual(listCompanies(db), [
      { id: acme, name: "Acme" },
      { id: zed, name: "Zed" },
    ]);
  } finally {
    db.close();
  }
});

test("lastScan returns the started_at of the newest scan, finished or not", () => {
  const db = openDb(dir);
  try {
    assert.equal(lastScan(db), undefined);

    const first = startScan(db, "2026-12-01T08:00:00.000Z", false);
    finishScan(db, first, "2026-12-01T08:05:00.000Z", 0);
    assert.equal(lastScan(db), "2026-12-01T08:00:00.000Z");

    startScan(db, "2026-12-02T08:00:00.000Z", true);
    assert.equal(lastScan(db), "2026-12-02T08:00:00.000Z");
  } finally {
    db.close();
  }
});

const SCORE: Score = {
  ratings: {
    growth: { rating: 5, reason: "a" },
    stack: { rating: 4, reason: "b" },
    salary: { rating: 3, reason: "c" },
    stability: { rating: 4, reason: "d" },
    remote_culture: { rating: 5, reason: "e" },
    product_interest: { rating: 2, reason: "f" },
  },
  disqualifiers: [],
};

const meta = (inputHash: string) => ({ inputHash, model: "sonnet", scoredAt: NOW });

test("a version-2 database migrates to the latest version and keeps its offers", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  dropResearchTables(first);
  first.exec("DROP TABLE scores");
  first.exec("PRAGMA user_version = 2");
  first.close();

  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offers").get()?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scores").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("the scores table refuses invalid JSON and a disqualified flag other than 0 or 1", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    insertOffer(db, companyId, "job-1");
    const offerId = Number(db.prepare("SELECT id FROM offers").get()?.id);
    const insert = (ratings: string, disqualifiers: string, disqualified: number) =>
      db
        .prepare(
          `INSERT INTO scores (offer_id, ratings, disqualifiers, disqualified, input_hash, model,
             scored_at) VALUES (?, ?, ?, ?, 'h', 'sonnet', ?)`,
        )
        .run(offerId, ratings, disqualifiers, disqualified, NOW);
    assert.throws(() => insert("not json", "[]", 0), /CHECK constraint failed/);
    assert.throws(() => insert("{}", "nope", 0), /CHECK constraint failed/);
    assert.throws(() => insert("{}", "[]", 2), /CHECK constraint failed/);
    insert("{}", "[]", 1);
  } finally {
    db.close();
  }
});

test("upsertScore stores and replaces a score; storedScore reads the ratings back", () => {
  const db = openDb(dir);
  try {
    const companyId = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(db, companyId, OFFER, NOW, PASS);
    const offerId = Number(db.prepare("SELECT id FROM offers").get()?.id);
    assert.equal(storedScore(db, "ashby", OFFER.atsId), undefined);

    upsertScore(db, offerId, SCORE, meta("h1"));
    assert.deepEqual(storedScore(db, "ashby", OFFER.atsId), {
      ratings: {
        growth: 5,
        stack: 4,
        salary: 3,
        stability: 4,
        remote_culture: 5,
        product_interest: 2,
      },
      disqualified: false,
    });

    const travel = { ...SCORE, disqualifiers: [{ name: "travel" as const, reason: "visits" }] };
    upsertScore(db, offerId, travel, meta("h2"));
    assert.equal(storedScore(db, "ashby", OFFER.atsId)?.disqualified, true);
    const row = db.prepare("SELECT COUNT(*) AS n, MAX(input_hash) AS h FROM scores").get();
    assert.deepEqual({ ...row }, { n: 1, h: "h2" });
  } finally {
    db.close();
  }
});

test("scoreCandidates: unscored and hash-changed open pass offers, newest first", () => {
  const db = openDb(dir);
  try {
    const companyId = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    const store = (atsId: string, firstSeen: string, filter: FilterResult = PASS) => {
      upsertOffer(
        db,
        companyId,
        { ...OFFER, atsId, title: `Engineer ${atsId}` },
        firstSeen,
        filter,
      );
      return Number(db.prepare("SELECT id FROM offers WHERE ats_id = ?").get(atsId)?.id);
    };
    const reject: FilterResult = { verdict: "reject", reasons: [] };
    store("unscored-old", "2026-12-01T00:00:00.000Z");
    store("unscored-new", "2026-12-03T00:00:00.000Z");
    upsertScore(db, store("changed", "2026-12-02T00:00:00.000Z"), SCORE, meta("old"));
    upsertScore(db, store("unchanged", "2026-12-02T00:00:00.000Z"), SCORE, meta("current"));
    const gone = store("gone", "2026-12-02T00:00:00.000Z");
    markOfferGone(db, gone, NOW);
    store("rejected", "2026-12-02T00:00:00.000Z", reject);

    const hash = (offer: Offer) => (offer.atsId === "changed" ? "new" : "current");
    const candidates = scoreCandidates(db, hash);
    assert.deepEqual(
      candidates.map((candidate) => candidate.offer.atsId),
      ["unscored-new", "changed", "unscored-old"],
    );
    assert.deepEqual(
      scoreCandidates(db, null).map((candidate) => candidate.offer.atsId),
      ["unscored-new", "unscored-old"],
      "without a hash only unscored offers",
    );
    assert.equal(candidates[0]?.companyName, "Acme");
    assert.deepEqual(candidates[0].offer, {
      ...OFFER,
      atsId: "unscored-new",
      title: "Engineer unscored-new",
    });
  } finally {
    db.close();
  }
});

test("listOffers and getOffer join the score", () => {
  const db = openDb(dir);
  try {
    const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
    upsertOffer(db, acme, OFFER, NOW, PASS);
    const id = Number(db.prepare("SELECT id FROM offers").get()?.id);
    const travel = { ...SCORE, disqualifiers: [{ name: "travel" as const, reason: "visits" }] };
    upsertScore(db, id, travel, meta("h"));

    assert.deepEqual(listOffers(db)[0]?.score, {
      ratings: {
        growth: 5,
        stack: 4,
        salary: 3,
        stability: 4,
        remote_culture: 5,
        product_interest: 2,
      },
      disqualifiers: ["travel"],
    });
    assert.deepEqual(getOffer(db, id)?.score, { ...travel, scoredAt: NOW });
  } finally {
    db.close();
  }
});

test("a database older than migration 3 opened by openExistingDb lists offers as unscored", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  dropResearchTables(first);
  first.exec("DROP TABLE scores");
  first.exec("PRAGMA user_version = 2");
  first.close();

  const db = openExistingDb(dir);
  try {
    assert.equal(listOffers(db)[0]?.score, null);
    const id = Number(db.prepare("SELECT id FROM offers").get()?.id);
    assert.equal(getOffer(db, id)?.score, null);
  } finally {
    db.close();
  }
});

// Research: migration 4, queue and dossiers.

test("a version-3 database migrates to the current version and keeps its rows", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  const offerId = Number(first.prepare("SELECT id FROM offers").get()?.id);
  upsertScore(first, offerId, SCORE, meta("h"));
  dropResearchTables(first);
  first.exec("PRAGMA user_version = 3");
  first.close();

  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offers").get()?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scores").get()?.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM research_queue").get()?.n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dossiers").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("the research queue refuses a reason other than offer or requested and negative attempts", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    const insert = (reason: string, attempts: number) =>
      db
        .prepare(
          "INSERT OR REPLACE INTO research_queue (company_id, reason, queued_at, attempts) VALUES (?, ?, ?, ?)",
        )
        .run(companyId, reason, NOW, attempts);
    assert.throws(() => insert("other", 0), /CHECK constraint failed/);
    assert.throws(() => insert("offer", -1), /CHECK constraint failed/);
    insert("offer", 0);
    insert("requested", 2);
  } finally {
    db.close();
  }
});

test("the dossiers table refuses invalid JSON, a file with / or not .md, and a duplicate file", () => {
  const db = openDb(dir);
  try {
    const first = insertCompany(db, "n8n");
    const second = insertCompany(db, "acme");
    const insert = (companyId: number, file: string, findings = "{}", prosCons = "{}") =>
      db
        .prepare(
          `INSERT INTO dossiers (company_id, file, findings, findings_hash, findings_at, pros_cons,
             pros_cons_hash, pros_cons_at, model) VALUES (?, ?, ?, 'f', ?, ?, 'p', ?, 'opus')`,
        )
        .run(companyId, file, findings, NOW, prosCons, NOW);
    assert.throws(() => insert(first, "ashby-n8n.md", "not json"), /CHECK constraint failed/);
    assert.throws(() => insert(first, "ashby-n8n.md", "{}", "nope"), /CHECK constraint failed/);
    assert.throws(() => insert(first, "../ashby-n8n.md"), /CHECK constraint failed/);
    assert.throws(() => insert(first, "a/b.md"), /CHECK constraint failed/);
    assert.throws(() => insert(first, "ashby-n8n.txt"), /CHECK constraint failed/);
    insert(first, "ashby-n8n.md");
    assert.throws(() => insert(second, "ashby-n8n.md"), /UNIQUE constraint failed: dossiers\.file/);
  } finally {
    db.close();
  }
});

function researchFindings(summary = "Automation company."): Findings {
  const sections: Findings["sections"] = Object.fromEntries(
    FIXED_SECTIONS.map(({ key }) => [key, []]),
  );
  sections.layoffs = [{ text: "No layoffs reported.", sources: ["https://example.com/a"] }];
  return { summary, website: "https://n8n.io", sections };
}

const PROS_CONS = { pros: ["Real ML work."], cons: ["Salary below target."] };

function dossier(file: string, summary?: string) {
  return {
    file,
    findings: researchFindings(summary),
    findingsHash: "fh",
    findingsAt: NOW,
    prosCons: PROS_CONS,
    prosConsHash: "ph",
    prosConsAt: NOW,
    model: "opus",
  };
}

test("researchCandidates: companies with an open pass offer scored without disqualifier, with ratings and dossier", () => {
  const db = openDb(dir);
  try {
    const reject: FilterResult = { verdict: "reject", reasons: [] };
    const travel = { ...SCORE, disqualifiers: [{ name: "travel" as const, reason: "visits" }] };
    const add = (slug: string) => upsertCompany(db, { name: slug, ats: "ashby", slug }, NOW);
    const store = (companyId: number, atsId: string, filter: FilterResult = PASS) => {
      upsertOffer(db, companyId, offer(atsId), NOW, filter);
      return Number(db.prepare("SELECT id FROM offers WHERE ats_id = ?").get(atsId)?.id);
    };

    const good = add("good");
    upsertScore(db, store(good, "good-1"), SCORE, meta("h"));
    const low = { ...SCORE, ratings: { ...SCORE.ratings, growth: { rating: 1, reason: "a" } } };
    upsertScore(db, store(good, "good-2"), low, meta("h"));
    upsertScore(db, store(good, "good-travel"), travel, meta("h"));
    const gone = add("gone");
    const goneOffer = store(gone, "gone-1");
    upsertScore(db, goneOffer, SCORE, meta("h"));
    markOfferGone(db, goneOffer, NOW);
    const rejected = add("rejected");
    upsertScore(db, store(rejected, "rejected-1", reject), SCORE, meta("h"));
    store(add("unscored"), "unscored-1");
    upsertScore(db, store(add("disqualified"), "disqualified-1"), travel, meta("h"));

    let candidates = researchCandidates(db);
    assert.deepEqual(
      candidates.map((candidate) => candidate.name),
      ["good"],
    );
    const [candidate] = candidates;
    assert.equal(candidate?.companyId, good);
    assert.equal(candidate.ats, "ashby");
    assert.equal(candidate.slug, "good");
    assert.equal(candidate.dossier, null);
    assert.deepEqual(candidate.ratings.map((ratings) => ratings.growth).sort(), [1, 5]);

    storeDossier(db, good, dossier("ashby-good.md"));
    candidates = researchCandidates(db);
    assert.deepEqual(candidates[0]?.dossier, dossier("ashby-good.md"));
  } finally {
    db.close();
  }
});

test("enqueueResearch keeps the first queued_at; researchQueue lists entries with their company", () => {
  const db = openDb(dir);
  try {
    const companyId = upsertCompany(db, { name: "n8n", ats: "ashby", slug: "n8n" }, NOW);
    enqueueResearch(db, companyId, "offer", "2026-12-01T00:00:00.000Z");
    enqueueResearch(db, companyId, "offer", "2026-12-02T00:00:00.000Z");

    assert.deepEqual(researchQueue(db), [
      {
        companyId,
        name: "n8n",
        ats: "ashby",
        slug: "n8n",
        reason: "offer",
        queuedAt: "2026-12-01T00:00:00.000Z",
        attempts: 0,
        lastError: null,
        lastAttemptAt: null,
        dossier: null,
        ratings: [],
      },
    ]);
  } finally {
    db.close();
  }
});

test("dropResearch removes an offer entry but never a requested one", () => {
  const db = openDb(dir);
  try {
    const fromOffer = insertCompany(db, "a");
    const requested = insertCompany(db, "b");
    enqueueResearch(db, fromOffer, "offer", NOW);
    enqueueResearch(db, requested, "requested", NOW);

    dropResearch(db, fromOffer);
    dropResearch(db, requested);

    assert.deepEqual(
      researchQueue(db).map((entry) => [entry.companyId, entry.reason]),
      [[requested, "requested"]],
    );
  } finally {
    db.close();
  }
});

test("recordResearchFailure counts the attempt and keeps the reason and time", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    enqueueResearch(db, companyId, "offer", NOW);
    recordResearchFailure(db, companyId, "timed out", "2026-12-03T11:00:00.000Z");
    recordResearchFailure(db, companyId, "invalid JSON", "2026-12-03T12:00:00.000Z");

    const [entry] = researchQueue(db);
    assert.equal(entry?.attempts, 2);
    assert.equal(entry.lastError, "invalid JSON");
    assert.equal(entry.lastAttemptAt, "2026-12-03T12:00:00.000Z");
  } finally {
    db.close();
  }
});

test("storeDossier upserts the dossier and deletes the queue row in one transaction", () => {
  const db = openDb(dir);
  try {
    const n8n = insertCompany(db, "n8n");
    const acme = insertCompany(db, "acme");
    enqueueResearch(db, n8n, "requested", NOW);
    storeDossier(db, n8n, dossier("ashby-n8n.md"));
    assert.deepEqual(researchQueue(db), []);

    storeDossier(db, n8n, dossier("ashby-n8n.md", "Updated."));
    const rows = db.prepare("SELECT company_id, findings FROM dossiers").all();
    assert.equal(rows.length, 1);
    assert.equal((JSON.parse(String(rows[0]?.findings)) as Findings).summary, "Updated.");

    // A failing upsert (duplicate file) keeps the queue row: nothing is half written.
    enqueueResearch(db, acme, "offer", NOW);
    assert.throws(() => {
      storeDossier(db, acme, dossier("ashby-n8n.md"));
    }, /UNIQUE constraint failed/);
    assert.deepEqual(
      researchQueue(db).map((entry) => entry.companyId),
      [acme],
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dossiers").get()?.n, 1);
  } finally {
    db.close();
  }
});

test("dossierOwner names the company whose dossier uses the file", () => {
  const db = openDb(dir);
  try {
    const n8n = insertCompany(db, "n8n");
    assert.equal(dossierOwner(db, "ashby-n8n.md"), undefined);
    storeDossier(db, n8n, dossier("ashby-n8n.md"));
    assert.deepEqual(dossierOwner(db, "ashby-n8n.md"), { companyId: n8n, name: "n8n" });
  } finally {
    db.close();
  }
});

// Dashboard: company page queries.

/** Builds a database at `version` (3: no research tables, 5: current) with one company. */
function databaseAt(version: 3 | 5): { companyId: number; offerId: number } {
  const db = openDb(dir);
  const companyId = insertCompany(db, "n8n");
  upsertOffer(db, companyId, offer("n8n-1"), NOW, PASS);
  const offerId = Number(db.prepare("SELECT id FROM offers").get()?.id);
  if (version === 3) {
    dropResearchTables(db);
    db.exec("PRAGMA user_version = 3");
  }
  db.close();
  return { companyId, offerId };
}

/**
 * Opens the database as the dashboard does (migrating it), runs `fn` and asserts the reads left
 * the file byte for byte unchanged.
 */
function readsUnchanged(fn: (db: DatabaseSync) => void): void {
  const file = path.join(dir, "jobs.db");
  const db = openExistingDb(dir);
  const before = fs.readFileSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ["jobs.db"]);
}

for (const version of [3, 5] as const) {
  test(`a version-${String(version)} database shows a company as not researched, and reads change nothing`, () => {
    const { companyId, offerId } = databaseAt(version);
    readsUnchanged((db) => {
      assert.deepEqual(getCompany(db, companyId), {
        id: companyId,
        name: "n8n",
        ats: "ashby",
        slug: "n8n",
      });
      assert.deepEqual(companyOffers(db, companyId), [{ id: offerId, title: "Title n8n-1" }]);
      assert.deepEqual(companyResearch(db, companyId), { dossier: null, queue: null });
    });
  });
}

test("getCompany returns undefined for an unknown id", () => {
  databaseAt(5);
  readsUnchanged((db) => {
    assert.equal(getCompany(db, 999999), undefined);
  });
});

test("companyOffers lists only the company's open offers that pass the hard filter, by title", () => {
  const db = openDb(dir);
  try {
    const n8n = insertCompany(db, "n8n");
    const acme = insertCompany(db, "acme");
    const store = (companyId: number, atsId: string, title: string, filter = PASS) => {
      upsertOffer(db, companyId, offer(atsId, { title }), NOW, filter);
      return Number(db.prepare("SELECT id FROM offers WHERE ats_id = ?").get(atsId)?.id);
    };
    const zeta = store(n8n, "z", "Zeta Engineer");
    const alpha = store(n8n, "a", "Alpha Engineer");
    markOfferGone(db, store(n8n, "g", "Gone Engineer"), NOW);
    store(n8n, "r", "Rejected Engineer", { verdict: "reject", reasons: [] });
    store(acme, "o", "Other Company Engineer");

    assert.deepEqual(companyOffers(db, n8n), [
      { id: alpha, title: "Alpha Engineer" },
      { id: zeta, title: "Zeta Engineer" },
    ]);
  } finally {
    db.close();
  }
});

test("companyResearch returns the queue entry of a queued company", () => {
  const { companyId } = databaseAt(5);
  const db = openDb(dir);
  enqueueResearch(db, companyId, "offer", NOW);
  recordResearchFailure(
    db,
    companyId,
    "claude -p timed out after 600000 ms",
    "2026-12-04T08:00:00.000Z",
  );
  db.close();

  readsUnchanged((ro) => {
    assert.deepEqual(companyResearch(ro, companyId), {
      dossier: null,
      queue: {
        reason: "offer",
        queuedAt: NOW,
        attempts: 1,
        lastError: "claude -p timed out after 600000 ms",
        lastAttemptAt: "2026-12-04T08:00:00.000Z",
      },
    });
  });
});

test("companyResearch returns the stored dossier of a researched company", () => {
  const { companyId } = databaseAt(5);
  const db = openDb(dir);
  storeDossier(db, companyId, dossier("ashby-n8n.md"));
  db.close();

  readsUnchanged((ro) => {
    assert.deepEqual(companyResearch(ro, companyId), {
      dossier: dossier("ashby-n8n.md"),
      queue: null,
    });
  });
});

test("a dossier stored before a section existed reads without that section", () => {
  const { companyId } = databaseAt(5);
  const db = openDb(dir);
  const old = dossier("ashby-n8n.md");
  storeDossier(db, companyId, old);
  const withoutSection: Findings["sections"] = { ...old.findings.sections };
  delete withoutSection.hiring_country;
  db.prepare("UPDATE dossiers SET findings = ? WHERE company_id = ?").run(
    JSON.stringify({ ...old.findings, sections: withoutSection }),
    companyId,
  );
  db.close();

  readsUnchanged((ro) => {
    const sections = companyResearch(ro, companyId).dossier?.findings.sections ?? {};
    assert.equal(Object.hasOwn(sections, "hiring_country"), false);
    assert.deepEqual(sections.layoffs, old.findings.sections.layoffs);
  });
});

// Tracking: migration 5, status and note per offer, research requests.

test("a version-4 database migrates to the current version with its offers kept", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  dropTrackingTable(first);
  first.exec("PRAGMA user_version = 4");
  first.close();

  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_VERSION);
    assert.equal(db.prepare("SELECT ats_id FROM offers").get()?.ats_id, "job-1");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offer_tracking").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("the tracking table refuses an unknown status, a note over 4000 characters and an unknown offer", () => {
  const db = openDb(dir);
  try {
    insertOffer(db, insertCompany(db, "n8n"), "job-1");
    const offerId = Number(db.prepare("SELECT id FROM offers").get()?.id);
    const insert = (id: number, status: string, note: string) =>
      db
        .prepare(
          "INSERT OR REPLACE INTO offer_tracking (offer_id, status, note, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(id, status, note, NOW);

    insert(offerId, "applied", "x".repeat(4000));
    assert.throws(() => insert(offerId, "done", ""), /CHECK constraint failed/);
    assert.throws(() => insert(offerId, "applied", "x".repeat(4001)), /CHECK constraint failed/);
    assert.throws(() => insert(offerId + 1, "applied", ""), /FOREIGN KEY constraint failed/);
  } finally {
    db.close();
  }
});

/** Stores one open `pass` offer for Acme; returns its id. */
function trackedOffer(db: DatabaseSync): number {
  const acme = upsertCompany(db, { name: "Acme", ats: "ashby", slug: "acme" }, NOW);
  upsertOffer(db, acme, OFFER, NOW, PASS);
  return Number(db.prepare("SELECT id FROM offers").get()?.id);
}

const tracking = (db: DatabaseSync, id: number) => {
  const listed = listOffers(db).find((row) => row.id === id);
  const detail = getOffer(db, id);
  assert.deepEqual(
    { status: listed?.status, note: listed?.note, at: listed?.trackingUpdatedAt },
    { status: detail?.status, note: detail?.note, at: detail?.trackingUpdatedAt },
    "listOffers and getOffer agree",
  );
  return { status: detail?.status, note: detail?.note, at: detail?.trackingUpdatedAt };
};

test("an untouched offer reads status new with an empty note and no save time", () => {
  const db = openDb(dir);
  try {
    const id = trackedOffer(db);
    assert.deepEqual(tracking(db, id), { status: "new", note: "", at: null });
  } finally {
    db.close();
  }
});

test("setOfferTracking stores status, note and time; a second save replaces them", () => {
  const db = openDb(dir);
  try {
    const id = trackedOffer(db);
    setOfferTracking(db, id, { status: "applied", note: "Sent CV.\nCall on Friday." }, NOW);
    assert.deepEqual(tracking(db, id), {
      status: "applied",
      note: "Sent CV.\nCall on Friday.",
      at: NOW,
    });

    const later = "2026-12-05T08:30:00.000Z";
    setOfferTracking(db, id, { status: "new", note: "" }, later);
    assert.deepEqual(tracking(db, id), { status: "new", note: "", at: later });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM offer_tracking").get()?.n, 1);
  } finally {
    db.close();
  }
});

test("going gone, reappearing and a disqualifying score leave status and note unchanged", () => {
  const db = openDb(dir);
  try {
    const id = trackedOffer(db);
    const acme = Number(db.prepare("SELECT company_id FROM offers").get()?.company_id);
    setOfferTracking(db, id, { status: "interesting", note: "Ask about salary." }, NOW);
    const saved = tracking(db, id);

    markOfferGone(db, id, "2026-12-04T10:00:00.000Z");
    assert.deepEqual(tracking(db, id), saved);
    upsertOffer(db, acme, OFFER, "2026-12-05T10:00:00.000Z", {
      verdict: "reject",
      reasons: [],
    });
    assert.equal(getOffer(db, id)?.goneAt, null, "the offer reappeared");
    assert.deepEqual(tracking(db, id), saved);
    const travel = { ...SCORE, disqualifiers: [{ name: "travel" as const, reason: "visits" }] };
    upsertScore(db, id, travel, meta("h"));
    assert.deepEqual(tracking(db, id), saved);
  } finally {
    db.close();
  }
});

const queueRow = (db: DatabaseSync, companyId: number) => {
  const row = db.prepare("SELECT * FROM research_queue WHERE company_id = ?").get(companyId);
  return row === undefined ? undefined : { ...row };
};

test("requestResearch puts an unqueued company on the queue as requested", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    requestResearch(db, companyId, NOW);
    assert.deepEqual(queueRow(db, companyId), {
      company_id: companyId,
      reason: "requested",
      queued_at: NOW,
      attempts: 0,
      last_error: null,
      last_attempt_at: null,
    });
  } finally {
    db.close();
  }
});

test("requestResearch turns an offer entry into a requested one, keeping its attempts and error", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    enqueueResearch(db, companyId, "offer", NOW);
    recordResearchFailure(db, companyId, "timed out", "2026-12-03T11:00:00.000Z");
    const later = "2026-12-04T09:00:00.000Z";

    requestResearch(db, companyId, later);

    assert.deepEqual(queueRow(db, companyId), {
      company_id: companyId,
      reason: "requested",
      queued_at: later,
      attempts: 1,
      last_error: "timed out",
      last_attempt_at: "2026-12-03T11:00:00.000Z",
    });
  } finally {
    db.close();
  }
});

test("requestResearch leaves an existing requested entry as it is", () => {
  const db = openDb(dir);
  try {
    const companyId = insertCompany(db, "n8n");
    requestResearch(db, companyId, NOW);
    recordResearchFailure(db, companyId, "timed out", "2026-12-03T11:00:00.000Z");
    const before = queueRow(db, companyId);

    requestResearch(db, companyId, "2026-12-04T09:00:00.000Z");

    assert.deepEqual(queueRow(db, companyId), before);
  } finally {
    db.close();
  }
});

// Discovery: migration 6 and discovered companies.

const LATER = "2026-12-04T10:00:00.000Z";

const VERIFIED: Verification = {
  kind: "product",
  summary: "Builds a Postgres development platform.",
  hiresInCountry: "yes",
  ats: "ashby",
  atsSlug: "supabase",
  careersUrl: "https://supabase.com/careers",
  reason: "Own product; remote roles open in EMEA.",
};

const verified = (
  status: "watched" | "manual" | "blocked" | "not_eligible",
  reason = "Checked.",
) => ({
  status,
  reason,
  model: "haiku",
  verifiedAt: LATER,
});

function discovered(db: DatabaseSync, key: string, now = NOW): number {
  upsertDiscovered(db, { key, name: key, sources: ["workremotely"], link: null }, now);
  return Number(db.prepare("SELECT id FROM discovered_companies WHERE name_key = ?").get(key)?.id);
}

test("a version-5 database migrates to 6 and keeps offers, scores, research and tracking", () => {
  const first = openDb(dir);
  const companyId = insertCompany(first, "n8n");
  insertOffer(first, companyId, "job-1");
  const offerId = Number(first.prepare("SELECT id FROM offers").get()?.id);
  upsertScore(first, offerId, SCORE, meta("h"));
  enqueueResearch(first, insertCompany(first, "acme"), "requested", NOW);
  storeDossier(first, companyId, dossier("ashby-n8n.md"));
  setOfferTracking(first, offerId, { status: "applied", note: "Sent CV." }, NOW);
  dropDiscoveryTable(first);
  first.exec("PRAGMA user_version = 5");
  first.close();

  const db = openDb(dir);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 6);
    for (const [table, count] of [
      ["companies", 2],
      ["offers", 1],
      ["scores", 1],
      ["research_queue", 1],
      ["dossiers", 1],
      ["offer_tracking", 1],
      ["discovered_companies", 0],
    ] as const) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, count, table);
    }
    assert.equal(db.prepare("SELECT note FROM offer_tracking").get()?.note, "Sent CV.");
  } finally {
    db.close();
  }
});

test("a new name is stored pending with its sources and link, and reported as new", () => {
  const db = openDb(dir);
  try {
    const isNew = upsertDiscovered(
      db,
      { key: "acme", name: "Acme Inc.", sources: ["justjoinit"], link: "https://acme.example" },
      NOW,
    );
    assert.equal(isNew, true);
    const row = { ...db.prepare("SELECT * FROM discovered_companies").get() };
    assert.equal(row.name, "Acme Inc.");
    assert.equal(row.sources, '["justjoinit"]');
    assert.equal(row.link, "https://acme.example");
    assert.equal(row.status, "pending");
    assert.equal(row.first_seen_at, NOW);
    assert.equal(row.last_seen_at, NOW);
    assert.equal(row.verify_failures, 0);
    assert.equal(countUnverified(db), 1);
  } finally {
    db.close();
  }
});

test("a name seen again only merges its sources and last-seen time", () => {
  const db = openDb(dir);
  try {
    upsertDiscovered(
      db,
      { key: "acme", name: "Acme Inc.", sources: ["workremotely"], link: null },
      NOW,
    );
    const id = Number(db.prepare("SELECT id FROM discovered_companies").get()?.id);
    recordVerification(db, id, { ...VERIFIED, kind: "intermediary" }, verified("blocked"));
    const before = { ...db.prepare("SELECT * FROM discovered_companies").get() };

    const isNew = upsertDiscovered(
      db,
      {
        key: "acme",
        name: "ACME",
        sources: ["justjoinit", "workremotely"],
        link: "https://acme.example",
      },
      LATER,
    );

    assert.equal(isNew, false);
    const after = { ...db.prepare("SELECT * FROM discovered_companies").get() };
    assert.deepEqual(after, {
      ...before,
      sources: '["workremotely","justjoinit"]',
      link: "https://acme.example",
      last_seen_at: LATER,
    });
  } finally {
    db.close();
  }
});

test("a stored link is kept when the name is seen again", () => {
  const db = openDb(dir);
  try {
    const company = { key: "acme", name: "Acme", sources: ["europeanremote"] as const };
    upsertDiscovered(
      db,
      { ...company, sources: [...company.sources], link: "https://a.example" },
      NOW,
    );
    upsertDiscovered(
      db,
      { ...company, sources: [...company.sources], link: "https://b.example" },
      LATER,
    );
    assert.equal(
      db.prepare("SELECT link FROM discovered_companies").get()?.link,
      "https://a.example",
    );
  } finally {
    db.close();
  }
});

test("candidates come fewest failures first, then earliest found, then by id, up to the limit", () => {
  const db = openDb(dir);
  try {
    const late = discovered(db, "late", LATER);
    const early = discovered(db, "early", NOW);
    const failing = discovered(db, "failing", "2026-12-01T00:00:00.000Z");
    const twin = discovered(db, "twin", NOW);
    const done = discovered(db, "done", "2026-11-01T00:00:00.000Z");
    recordVerificationFailure(db, failing);
    recordVerification(db, done, VERIFIED, verified("watched"));

    assert.deepEqual(
      discoveryCandidates(db, 10).map((c) => c.id),
      [early, twin, late, failing],
    );
    assert.deepEqual(
      discoveryCandidates(db, 2).map((c) => c.key),
      ["early", "twin"],
    );
    assert.deepEqual(discoveryCandidates(db, 0), []);
    assert.equal(countUnverified(db), 4);
    assert.equal(
      db.prepare("SELECT verify_failures FROM discovered_companies WHERE id = ?").get(failing)
        ?.verify_failures,
      1,
    );
  } finally {
    db.close();
  }
});

test("a candidate carries its name, sources and link", () => {
  const db = openDb(dir);
  try {
    upsertDiscovered(
      db,
      { key: "acme", name: "Acme", sources: ["workremotely", "europeanremote"], link: null },
      NOW,
    );
    const [candidate] = discoveryCandidates(db, 1);
    assert.deepEqual(
      { ...candidate, id: undefined },
      {
        id: undefined,
        key: "acme",
        name: "Acme",
        sources: ["workremotely", "europeanremote"],
        link: null,
      },
    );
  } finally {
    db.close();
  }
});

test("recordVerification stores the answer, status, model and time; watchedDiscovered lists watched ones", () => {
  const db = openDb(dir);
  try {
    const watched = discovered(db, "supabase");
    const manual = discovered(db, "acme");
    recordVerification(db, watched, VERIFIED, verified("watched", VERIFIED.reason));
    recordVerification(
      db,
      manual,
      { ...VERIFIED, ats: "lever", atsSlug: "acme" },
      verified("manual", 'Lever board "acme" not found (HTTP 404).'),
    );

    const row = db.prepare("SELECT * FROM discovered_companies WHERE id = ?").get(watched);
    assert.deepEqual(
      {
        status: row?.status,
        kind: row?.kind,
        summary: row?.summary,
        hires: row?.hires_in_country,
        ats: row?.ats,
        slug: row?.ats_slug,
        careers: row?.careers_url,
        reason: row?.reason,
        model: row?.model,
        at: row?.verified_at,
      },
      {
        status: "watched",
        kind: "product",
        summary: VERIFIED.summary,
        hires: "yes",
        ats: "ashby",
        slug: "supabase",
        careers: "https://supabase.com/careers",
        reason: VERIFIED.reason,
        model: "haiku",
        at: LATER,
      },
    );
    assert.equal(
      db.prepare("SELECT reason FROM discovered_companies WHERE id = ?").get(manual)?.reason,
      'Lever board "acme" not found (HTTP 404).',
    );
    assert.deepEqual(watchedDiscovered(db), [{ name: "supabase", ats: "ashby", slug: "supabase" }]);
    assert.equal(countUnverified(db), 0);
  } finally {
    db.close();
  }
});

test("a new database stores not_eligible with hires_in_country and rejects no_poland", () => {
  const db = openDb(dir);
  try {
    const id = discovered(db, "horizon3");
    recordVerification(db, id, { ...VERIFIED, hiresInCountry: "no" }, verified("not_eligible"));
    const row = db.prepare("SELECT status, hires_in_country FROM discovered_companies").get();
    assert.deepEqual({ ...row }, { status: "not_eligible", hires_in_country: "no" });

    const other = discovered(db, "acme");
    assert.throws(
      () =>
        db
          .prepare(
            "UPDATE discovered_companies SET status = 'no_poland', verified_at = ? WHERE id = ?",
          )
          .run(LATER, other),
      /CHECK constraint failed/,
    );
  } finally {
    db.close();
  }
});

test("recordVerification leaves a company that is no longer pending unchanged", () => {
  const db = openDb(dir);
  try {
    const id = discovered(db, "acme");
    recordVerification(
      db,
      id,
      { ...VERIFIED, kind: "intermediary" },
      verified("blocked", "Agency."),
    );
    recordVerification(db, id, VERIFIED, verified("watched"));
    assert.equal(db.prepare("SELECT status FROM discovered_companies").get()?.status, "blocked");
  } finally {
    db.close();
  }
});

test("the checks reject a watched row without a supported ATS and slug, a blocked non-intermediary, and a verified row without verified_at", () => {
  const db = openDb(dir);
  try {
    let count = 0;
    const insert = (overrides: Record<string, string | null>) => {
      count++;
      const columns = {
        name: "Acme",
        name_key: `acme${String(count)}`,
        sources: "[]",
        first_seen_at: NOW,
        last_seen_at: NOW,
        ...overrides,
      };
      const names = Object.keys(columns);
      const values = Object.values(columns);
      return db
        .prepare(
          `INSERT INTO discovered_companies (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        )
        .run(...values);
    };
    const ok = { kind: "product", verified_at: NOW };
    assert.throws(
      () => insert({ ...ok, status: "watched", ats: "other", ats_slug: "acme" }),
      /CHECK constraint failed/,
    );
    assert.throws(
      () => insert({ ...ok, status: "watched", ats: "ashby", ats_slug: null }),
      /CHECK constraint failed/,
    );
    assert.throws(() => insert({ ...ok, status: "blocked" }), /CHECK constraint failed/);
    assert.throws(
      () => insert({ status: "manual", kind: "unclear", verified_at: null }),
      /CHECK constraint failed/,
    );
    assert.throws(() => insert({ status: "pending", verified_at: NOW }), /CHECK constraint failed/);
    assert.throws(() => insert({ status: "ignored" }), /CHECK constraint failed/);
    assert.throws(() => insert({ status: "pending", kind: "agency" }), /CHECK constraint failed/);
    assert.throws(() => insert({ status: "pending", sources: "nope" }), /CHECK constraint failed/);
    assert.throws(() => insert({ status: "pending", name_key: "" }), /CHECK constraint failed/);
    insert({ ...ok, status: "watched", ats: "ashby", ats_slug: "acme" });
    insert({ status: "blocked", kind: "intermediary", verified_at: NOW });
    insert({ status: "pending" });
  } finally {
    db.close();
  }
});

test("the database refuses to unblock a company, but lets it be seen again", () => {
  const db = openDb(dir);
  try {
    const id = discovered(db, "acme");
    recordVerification(
      db,
      id,
      { ...VERIFIED, kind: "intermediary" },
      verified("blocked", "Agency."),
    );
    for (const status of ["pending", "watched", "manual", "not_eligible"]) {
      assert.throws(
        () =>
          db
            .prepare("UPDATE discovered_companies SET status = ?, verified_at = ? WHERE id = ?")
            .run(status, status === "pending" ? null : LATER, id),
        /a blocked company stays blocked/,
        status,
      );
    }
    assert.equal(db.prepare("SELECT status FROM discovered_companies").get()?.status, "blocked");
    upsertDiscovered(db, { key: "acme", name: "Acme", sources: ["justjoinit"], link: null }, LATER);
    assert.equal(
      db.prepare("SELECT last_seen_at FROM discovered_companies").get()?.last_seen_at,
      LATER,
    );
  } finally {
    db.close();
  }
});
