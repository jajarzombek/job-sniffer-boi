import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Offer } from "../src/ats/types.ts";
import { ClaudeError, type RunClaude } from "../src/claude.ts";
import {
  enqueueResearch,
  markOfferGone,
  openDb,
  recordResearchFailure,
  requestResearch,
  researchQueue,
  storeDossier,
  upsertCompany,
  upsertOffer,
  upsertScore,
} from "../src/db.ts";
import type { Findings } from "../src/prompts/research.ts";
import type { Score } from "../src/prompts/score.ts";
import type { CriterionDef } from "../src/score.ts";
import { findingsHash, prosConsHash, runResearch, syncResearchQueue } from "../src/research.ts";
import { type Section, sectionsFor } from "../src/sections.ts";

const NOW = "2026-12-03T10:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const PROFILE = "I write TypeScript.";
const SPAIN = { code: "ES", name: "Spain" };
const POLAND = { code: "PL", name: "Poland" };
const PRACTICES: Section = {
  key: "engineering_practices",
  heading: "Engineering practices",
  description: "how code review, testing and releases are done",
};
const ON_CALL: Section = {
  key: "on_call",
  heading: "On-call and incidents",
  description: "how on-call work is organised and paid",
};
/** The extra sections of `research.json` in most tests. */
const EXTRAS = [PRACTICES];

let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
  db = openDb(dir);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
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

function offer(atsId: string): Offer {
  return {
    ats: "ashby",
    atsId,
    title: `Engineer ${atsId}`,
    department: null,
    team: null,
    employmentType: null,
    workplaceType: "Remote",
    isRemote: true,
    locations: ["Poland"],
    url: `https://jobs.ashbyhq.com/acme/${atsId}`,
    publishedAt: null,
    compensation: null,
    description: null,
  };
}

/** A score with the same rating for every criterion. */
function uniform(rating: number): Score {
  const ratings = Object.fromEntries(
    Object.keys(SCORE.ratings).map((criterion) => [criterion, { rating, reason: "r" }]),
  ) as Score["ratings"];
  return { ratings, disqualifiers: [] };
}

/** A company with one open `pass` offer scored without a disqualifier; returns ids. */
function qualifying(slug: string, score: Score = SCORE): { companyId: number; offerId: number } {
  const companyId = upsertCompany(db, { name: slug, ats: "ashby", slug }, NOW);
  upsertOffer(db, companyId, offer(`${slug}-1`), NOW, { verdict: "pass", reasons: [] });
  const offerId = Number(db.prepare("SELECT id FROM offers WHERE ats_id = ?").get(`${slug}-1`)?.id);
  upsertScore(db, offerId, score, { inputHash: "h", model: "sonnet", scoredAt: NOW });
  return { companyId, offerId };
}

function findings(): Findings {
  const sections: Findings["sections"] = Object.fromEntries(
    sectionsFor(SPAIN, EXTRAS).map(({ key }) => [key, []]),
  );
  sections.layoffs = [{ text: "No layoffs reported.", sources: ["https://example.com/a"] }];
  return { summary: "Automation company.", website: "https://n8n.io", sections };
}

/**
 * Stores a dossier for `slug` made `age` days ago from the current prompts, `profile`, `country`
 * and extra sections.
 */
function researched(
  companyId: number,
  slug: string,
  age: number,
  profile = PROFILE,
  country = SPAIN,
  extras: readonly Section[] = EXTRAS,
): void {
  const company = { name: slug, ats: "ashby", slug };
  storeDossier(db, companyId, {
    file: `ashby-${slug}.md`,
    findings: findings(),
    findingsHash: findingsHash(company, country, extras),
    findingsAt: daysAgo(age),
    prosCons: { pros: ["Real ML work."], cons: ["Salary below target."] },
    prosConsHash: prosConsHash(findings(), profile, extras),
    prosConsAt: daysAgo(age),
    model: "opus",
  });
}

const sync = (profile: string | null = PROFILE, extras: readonly Section[] = EXTRAS) =>
  syncResearchQueue({ db, profile, country: SPAIN, extras, now: () => NOW });

const queued = () => researchQueue(db).map((entry) => entry.name);

describe("hashes", () => {
  test("findingsHash changes with name, ATS, slug and country code, not the country name", () => {
    const company = { name: "n8n", ats: "ashby", slug: "n8n" };
    const base = findingsHash(company, SPAIN, EXTRAS);
    assert.match(base, /^[0-9a-f]{64}$/);
    assert.equal(findingsHash({ ...company }, { ...SPAIN }, [...EXTRAS]), base);
    assert.notEqual(findingsHash({ ...company, name: "N8N" }, SPAIN, EXTRAS), base);
    assert.notEqual(findingsHash({ ...company, ats: "lever" }, SPAIN, EXTRAS), base);
    assert.notEqual(findingsHash({ ...company, slug: "n8n-io" }, SPAIN, EXTRAS), base);
    assert.notEqual(findingsHash(company, POLAND, EXTRAS), base);
    assert.equal(findingsHash(company, { ...SPAIN, name: "España" }, EXTRAS), base);
  });

  test("findingsHash changes with the extra sections' keys, descriptions and order, not headings", () => {
    const company = { name: "n8n", ats: "ashby", slug: "n8n" };
    const base = findingsHash(company, SPAIN, [PRACTICES, ON_CALL]);
    assert.notEqual(findingsHash(company, SPAIN, [PRACTICES]), base);
    assert.notEqual(findingsHash(company, SPAIN, [ON_CALL, PRACTICES]), base);
    assert.notEqual(
      findingsHash(company, SPAIN, [PRACTICES, { ...ON_CALL, key: "on_call_work" }]),
      base,
    );
    assert.notEqual(
      findingsHash(company, SPAIN, [PRACTICES, { ...ON_CALL, description: "who is on call" }]),
      base,
    );
    assert.equal(
      findingsHash(company, SPAIN, [PRACTICES, { ...ON_CALL, heading: "On call" }]),
      base,
    );
  });

  test("prosConsHash changes with the findings, the profile and the extra headings", () => {
    const base = prosConsHash(findings(), PROFILE, EXTRAS);
    assert.equal(prosConsHash(findings(), PROFILE, [...EXTRAS]), base);
    assert.notEqual(prosConsHash(findings(), "Another profile.", EXTRAS), base);
    assert.notEqual(prosConsHash({ ...findings(), summary: "Other." }, PROFILE, EXTRAS), base);
    assert.notEqual(
      prosConsHash(findings(), PROFILE, [{ ...PRACTICES, heading: "Practices" }]),
      base,
    );
    assert.equal(
      prosConsHash(findings(), PROFILE, [{ ...PRACTICES, description: "how code is reviewed" }]),
      base,
    );
  });
});

describe("syncResearchQueue", () => {
  test("queues a new qualifying company and returns the queue length", () => {
    qualifying("n8n");
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["n8n"]);
    assert.equal(researchQueue(db)[0]?.queuedAt, NOW);
    assert.equal(researchQueue(db)[0]?.reason, "offer");
  });

  test("keeps the first queued time on a later sync", () => {
    qualifying("n8n");
    syncResearchQueue({
      db,
      profile: PROFILE,
      country: SPAIN,
      extras: EXTRAS,
      now: () => daysAgo(1),
    });
    sync();
    assert.equal(researchQueue(db)[0]?.queuedAt, daysAgo(1));
  });

  test("does not queue a company whose dossier is 10 days old with matching hashes", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    assert.equal(sync(), 0);
    assert.deepEqual(queued(), []);
  });

  test("queues a company whose findings are 184 days old, not one at 183 days", () => {
    researched(qualifying("old").companyId, "old", 184);
    researched(qualifying("edge").companyId, "edge", 183);
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["old"]);
  });

  test("queues a company whose findings hash differs", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    db.prepare("UPDATE dossiers SET findings_hash = 'older prompt'").run();
    assert.equal(sync(), 1);
  });

  test("a dossier researched for another country is queued", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10, PROFILE, POLAND);
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["n8n"]);
  });

  test("an added extra section queues it", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    assert.equal(sync(PROFILE, EXTRAS), 0);
    assert.equal(sync(PROFILE, [...EXTRAS, ON_CALL]), 1);
  });

  test("a heading-only change queues it when the profile is known", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    const renamed = [{ ...PRACTICES, heading: "How we build" }];
    assert.equal(sync(null, renamed), 0);
    assert.equal(sync(PROFILE, renamed), 1);
  });

  test("a changed profile queues it; a null profile does not", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10, "An older profile.");
    assert.equal(sync(null), 0);
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["n8n"]);
  });

  test("an offer entry whose matching offer is gone is removed", () => {
    const { offerId } = qualifying("n8n");
    sync();
    markOfferGone(db, offerId, NOW);
    assert.equal(sync(), 0);
    assert.deepEqual(queued(), []);
  });

  test("an offer entry that no longer needs research is removed", () => {
    const { companyId } = qualifying("n8n");
    sync();
    researched(companyId, "n8n", 10);
    enqueueResearch(db, companyId, "offer", NOW);
    assert.equal(sync(), 0);
  });

  test("a requested entry for a company with no offers stays", () => {
    const companyId = upsertCompany(db, { name: "solo", ats: "ashby", slug: "solo" }, NOW);
    enqueueResearch(db, companyId, "requested", NOW);
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["solo"]);
  });

  test("a company requested through requestResearch without open offers stays", () => {
    const { companyId, offerId } = qualifying("n8n");
    sync();
    requestResearch(db, companyId, NOW);
    markOfferGone(db, offerId, NOW);
    assert.equal(sync(), 1);
    assert.deepEqual(queued(), ["n8n"]);
    assert.equal(researchQueue(db)[0]?.reason, "requested");
  });

  test("a requested entry for a researched company stays", () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    enqueueResearch(db, companyId, "requested", NOW);
    assert.equal(sync(), 1);
  });
});

const CRITERIA: CriterionDef[] = [
  { key: "growth", description: "room to grow", weight: 25 },
  { key: "stack", description: "fit of the tech stack", weight: 20 },
  { key: "salary", description: null, weight: 20 },
  { key: "stability", description: "company stability", weight: 15 },
  { key: "remote_culture", description: "remote work culture", weight: 10 },
  { key: "product_interest", description: "interest in the product", weight: 10 },
];

const PROS_CONS = { pros: ["Real ML work."], cons: ["Salary below target."] };

interface Call {
  key: string;
  prompt: string;
  model: string;
  tools: string[];
  timeoutMs: number | undefined;
}

/**
 * A fake `runClaude` keyed by the prompt's `Recording: <kind>/<key>` line. Answers valid findings
 * and pros and cons by default; `answers` replaces one key's answer with a value or a `ClaudeError`.
 */
function fakeClaude(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const run: RunClaude = (prompt, { model, tools, parse, timeoutMs }) => {
    const key = /^Recording: (\S+)$/m.exec(prompt.split("\n").at(-1) ?? "")?.[1] ?? "";
    calls.push({ key, prompt, model, tools, timeoutMs });
    const answer = Object.hasOwn(answers, key)
      ? answers[key]
      : key.startsWith("research/")
        ? findings()
        : PROS_CONS;
    if (answer instanceof Error) return Promise.reject(answer);
    try {
      return Promise.resolve(parse(answer));
    } catch (error) {
      return Promise.reject(new ClaudeError(`schema: ${(error as Error).message}`));
    }
  };
  return { run, calls, keys: () => calls.map((call) => call.key) };
}

/** Runs research on the shared database with `dir` as the data directory. */
function research(
  claude: ReturnType<typeof fakeClaude>,
  limit = 5,
  profile = PROFILE,
  newOnly = false,
  extras: readonly Section[] = EXTRAS,
) {
  let stderr = "";
  const outcome = runResearch({
    db,
    runClaude: claude.run,
    profile,
    country: SPAIN,
    extras,
    criteria: CRITERIA,
    limit,
    newOnly,
    dataDir: dir,
    now: () => NOW,
    stderr: (text) => {
      stderr += text;
    },
  });
  return outcome.then((result) => ({ ...result, stderr }));
}

const dossierFile = (slug: string) => path.join(dir, "companies", `ashby-${slug}.md`);

describe("runResearch", () => {
  test("makes the findings call with web tools and no profile, then pros and cons without tools", async () => {
    qualifying("n8n");
    const claude = fakeClaude();
    await research(claude);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
    const [findingsCall, prosConsCall] = claude.calls;
    assert.equal(findingsCall?.model, "opus");
    assert.deepEqual(findingsCall.tools, ["WebSearch", "WebFetch"]);
    assert.equal(findingsCall.timeoutMs, 1_200_000);
    assert.ok(!findingsCall.prompt.includes(PROFILE), "the findings prompt holds no profile");
    assert.match(findingsCall.prompt, /<company_data>[\s\S]*Name: n8n[\s\S]*<\/company_data>/);
    assert.equal(prosConsCall?.model, "opus");
    assert.deepEqual(prosConsCall.tools, []);
    assert.equal(prosConsCall.timeoutMs, undefined);
    assert.ok(prosConsCall.prompt.includes(PROFILE));
    assert.match(
      prosConsCall.prompt,
      /<findings_data>[\s\S]*No layoffs reported\.[\s\S]*<\/findings_data>/,
    );
  });

  test("writes companies/ashby-n8n.md, stores the dossier and removes the queue row", async () => {
    const { companyId } = qualifying("n8n");
    const outcome = await research(fakeClaude());

    const text = fs.readFileSync(dossierFile("n8n"), "utf8");
    assert.match(text, /^# n8n$/m);
    assert.match(text, /^- Researched: 2026-12-03$/m);
    assert.match(text, /^- Board: <https:\/\/jobs\.ashbyhq\.com\/n8n>$/m);
    assert.match(text, /^- No layoffs reported\. \[1\]$/m);
    assert.match(text, /^- Real ML work\.$/m);
    assert.deepEqual(fs.readdirSync(path.join(dir, "companies")), ["ashby-n8n.md"]);
    assert.deepEqual(queued(), []);
    const row = db.prepare("SELECT * FROM dossiers WHERE company_id = ?").get(companyId);
    assert.equal(row?.file, "ashby-n8n.md");
    assert.equal(row.model, "opus");
    assert.equal(row.findings_at, NOW);
    assert.equal(row.pros_cons_at, NOW);
    assert.equal(
      row.findings_hash,
      findingsHash({ name: "n8n", ats: "ashby", slug: "n8n" }, SPAIN, EXTRAS),
    );
    assert.equal(row.pros_cons_hash, prosConsHash(findings(), PROFILE, EXTRAS));
    assert.deepEqual(outcome.dossiers, [{ company: "n8n", file: dossierFile("n8n") }]);
    assert.equal(sync(), 0, "the stored dossier needs no new research");
  });

  test("with limit 1 the higher best weighted score goes first", async () => {
    qualifying("low", uniform(3));
    qualifying("high", uniform(5));
    const claude = fakeClaude();
    const outcome = await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-high", "proscons/ashby-high"]);
    assert.deepEqual(queued(), ["low"]);
    assert.equal(outcome.waiting, 1);
  });

  test("with limit 1 a score made with other criteria counts as unscored", async () => {
    // All fives, but without the configured `stability`: no weighted score, not a high one.
    const ratings = Object.fromEntries(
      Object.entries(uniform(5).ratings).filter(([key]) => key !== "stability"),
    );
    qualifying("other", { ratings, disqualifiers: [] });
    qualifying("low", uniform(1));
    const claude = fakeClaude();
    await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-low", "proscons/ashby-low"]);
  });

  test("with limit 1 a company that failed before goes after one never tried", async () => {
    qualifying("low", uniform(3));
    const { companyId } = qualifying("high", uniform(5));
    sync();
    recordResearchFailure(db, companyId, "timed out", NOW);
    const claude = fakeClaude();
    await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-low", "proscons/ashby-low"]);
  });

  test("newOnly researches only companies without a dossier and leaves the rest waiting", async () => {
    const { companyId: oldId } = qualifying("old", uniform(5));
    researched(oldId, "old", 200);
    const { companyId: newId } = qualifying("new", uniform(3));
    sync();
    recordResearchFailure(db, newId, "timed out", NOW);
    const claude = fakeClaude();
    const outcome = await research(claude, 5, PROFILE, true);

    assert.deepEqual(claude.keys(), ["research/ashby-new", "proscons/ashby-new"]);
    assert.deepEqual(queued(), ["old"]);
    assert.equal(outcome.waiting, 1);
  });

  test("with limit 1 a requested entry goes first, oldest request first", async () => {
    qualifying("high", uniform(5));
    const newer = upsertCompany(db, { name: "newer", ats: "ashby", slug: "newer" }, NOW);
    const older = upsertCompany(db, { name: "older", ats: "ashby", slug: "older" }, NOW);
    enqueueResearch(db, newer, "requested", daysAgo(1));
    enqueueResearch(db, older, "requested", daysAgo(2));
    const claude = fakeClaude();
    await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-older", "proscons/ashby-older"]);
  });

  test("a requested entry with a fresh dossier makes both calls", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    enqueueResearch(db, companyId, "requested", NOW);
    const claude = fakeClaude();
    const outcome = await research(claude);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
    assert.equal(outcome.researched, 1);
  });

  test("a company requested through requestResearch with a 10-day-old dossier gets both calls", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    requestResearch(db, companyId, NOW);
    const claude = fakeClaude();
    await research(claude);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
  });

  test("with limit 1 a requested company goes before an offer entry with a higher best score", async () => {
    qualifying("high", uniform(5));
    const { companyId } = qualifying("low", uniform(1));
    sync();
    requestResearch(db, companyId, NOW);
    const claude = fakeClaude();
    await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-low", "proscons/ashby-low"]);
    assert.deepEqual(queued(), ["high"]);
  });

  test("a change of country from PL to ES makes both calls, with the new country in the prompts", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10, PROFILE, POLAND);
    const claude = fakeClaude();
    const outcome = await research(claude);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
    assert.equal(outcome.researched, 1);
    const [findingsCall, prosConsCall] = claude.calls;
    assert.match(findingsCall?.prompt ?? "", /- hiring_country: whether someone living in Spain/);
    assert.match(prosConsCall?.prompt ?? "", /^Hiring from Spain:$/m);
    assert.match(fs.readFileSync(dossierFile("n8n"), "utf8"), /^## Hiring from Spain$/m);
  });

  test("an unchanged configuration makes no call", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    const claude = fakeClaude();
    const outcome = await research(claude);

    assert.deepEqual(claude.calls, []);
    assert.equal(outcome.researched + outcome.prosConsOnly, 0);
  });

  test("an added extra section makes both calls and asks for it", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    const extras = [...EXTRAS, ON_CALL];
    const claude = fakeClaude({
      "research/ashby-n8n": { ...findings(), sections: { ...findings().sections, on_call: [] } },
    });
    const outcome = await research(claude, 5, PROFILE, false, extras);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
    assert.equal(outcome.researched, 1);
    assert.match(
      claude.calls[0]?.prompt ?? "",
      /^- on_call: how on-call work is organised and paid$/m,
    );
    assert.match(fs.readFileSync(dossierFile("n8n"), "utf8"), /^## On-call and incidents$/m);
    assert.equal(sync(PROFILE, extras), 0, "the new dossier matches the new sections");
  });

  test("a heading-only change makes just the pros-and-cons call, with the new heading", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10);
    const renamed = [{ ...PRACTICES, heading: "How we build" }];
    const claude = fakeClaude();
    const outcome = await research(claude, 5, PROFILE, false, renamed);

    assert.deepEqual(claude.keys(), ["proscons/ashby-n8n"]);
    assert.equal(outcome.prosConsOnly, 1);
    assert.match(claude.calls[0]?.prompt ?? "", /^How we build:$/m);
    assert.match(fs.readFileSync(dossierFile("n8n"), "utf8"), /^## How we build$/m);
    assert.equal(sync(PROFILE, renamed), 0);
  });

  test("findings older than 183 days make both calls", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 184);
    const claude = fakeClaude();
    await research(claude);

    assert.deepEqual(claude.keys(), ["research/ashby-n8n", "proscons/ashby-n8n"]);
  });

  test("limit 0 calls nothing and leaves the queue", async () => {
    qualifying("a");
    qualifying("b");
    const claude = fakeClaude();
    const outcome = await research(claude, 0);

    assert.deepEqual(claude.calls, []);
    assert.equal(outcome.waiting, 2);
    assert.equal(fs.existsSync(path.join(dir, "companies")), false);
  });

  test("an empty queue calls nothing", async () => {
    const claude = fakeClaude();
    const outcome = await research(claude);

    assert.deepEqual(claude.calls, []);
    assert.deepEqual(outcome, {
      researched: 0,
      prosConsOnly: 0,
      waiting: 0,
      failures: [],
      dossiers: [],
      stderr: "",
    });
  });

  test("a profile-only change makes just the pros-and-cons call with the stored findings", async () => {
    const { companyId } = qualifying("n8n");
    researched(companyId, "n8n", 10, "An older profile.");
    const stored = { ...findings(), summary: "Stored summary." };
    db.prepare("UPDATE dossiers SET findings = ?").run(JSON.stringify(stored));
    const claude = fakeClaude();
    const outcome = await research(claude);

    assert.deepEqual(claude.keys(), ["proscons/ashby-n8n"]);
    assert.match(claude.calls[0]?.prompt ?? "", /Summary: Stored summary\./);
    assert.equal(outcome.prosConsOnly, 1);
    assert.equal(outcome.researched, 0);
    const row = db.prepare("SELECT * FROM dossiers").get();
    assert.equal(row?.findings_at, daysAgo(10), "the findings keep their date");
    assert.equal(row.pros_cons_at, NOW);
    assert.equal(row.pros_cons_hash, prosConsHash(stored, PROFILE, EXTRAS));
    assert.match(fs.readFileSync(dossierFile("n8n"), "utf8"), /^Summary: Stored summary\.$/m);
    assert.deepEqual(queued(), []);
  });
});

describe("runResearch: failures", () => {
  /** A company with a dossier 200 days old and its file; returns the file bytes and the row. */
  function withOldDossier(slug: string) {
    const { companyId } = qualifying(slug);
    researched(companyId, slug, 200);
    fs.mkdirSync(path.join(dir, "companies"), { recursive: true });
    fs.writeFileSync(dossierFile(slug), "old dossier\n");
    const row = () => db.prepare("SELECT * FROM dossiers WHERE company_id = ?").get(companyId);
    return { companyId, before: { file: fs.readFileSync(dossierFile(slug)), row: row() }, row };
  }

  const cases = [
    {
      name: "a schema-invalid findings answer",
      answers: { "research/ashby-n8n": { summary: "x", website: null, sections: {} } },
      reason: /schema: "sections\.product_customers" is missing/,
      keys: ["research/ashby-n8n"],
    },
    {
      name: "a ClaudeError from the pros-and-cons call",
      answers: { "proscons/ashby-n8n": new ClaudeError("claude -p timed out after 120000 ms") },
      reason: /timed out after 120000 ms/,
      keys: ["research/ashby-n8n", "proscons/ashby-n8n"],
    },
  ];

  for (const { name, answers, reason, keys } of cases) {
    test(`${name} keeps the dossier and its file and counts an attempt`, async () => {
      const { companyId, before, row } = withOldDossier("n8n");
      const claude = fakeClaude(answers);
      const outcome = await research(claude);

      assert.deepEqual(claude.keys(), keys);
      assert.deepEqual(fs.readFileSync(dossierFile("n8n")), before.file);
      assert.deepEqual(fs.readdirSync(path.join(dir, "companies")), ["ashby-n8n.md"]);
      assert.deepEqual(row(), before.row);
      const [entry] = researchQueue(db);
      assert.equal(entry?.companyId, companyId);
      assert.equal(entry.attempts, 1);
      assert.match(entry.lastError ?? "", reason);
      assert.equal(entry.lastAttemptAt, NOW);
      assert.equal(outcome.failures.length, 1);
      assert.equal(outcome.failures[0]?.company, "n8n");
      assert.match(outcome.failures[0].reason, reason);
      assert.match(outcome.stderr, /^Research failed for \[n8n\]: /m);
      assert.deepEqual(outcome.dossiers, []);
    });
  }

  test("a schema-invalid findings answer for a new company writes no file", async () => {
    qualifying("n8n");
    const claude = fakeClaude({ "research/ashby-n8n": { summary: "" } });
    await research(claude);

    assert.equal(fs.existsSync(dossierFile("n8n")), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dossiers").get()?.n, 0);
    assert.equal(researchQueue(db)[0]?.attempts, 1);
  });

  test("a failed company counts toward the limit", async () => {
    qualifying("low", uniform(3));
    qualifying("high", uniform(5));
    const claude = fakeClaude({ "research/ashby-high": new ClaudeError("boom") });
    const outcome = await research(claude, 1);

    assert.deepEqual(claude.keys(), ["research/ashby-high"]);
    assert.equal(outcome.failures.length, 1);
    assert.equal(outcome.waiting, 1);
  });

  test("a dossier file name owned by another company fails this company without a call or a write", async () => {
    const { companyId: ownerId } = qualifying("my.co", uniform(5));
    const { companyId: otherId } = qualifying("my_co", uniform(3));
    const claude = fakeClaude();
    const outcome = await research(claude);

    const file = path.join(dir, "companies", "ashby-my-co.md");
    assert.deepEqual(claude.keys(), ["research/ashby-my.co", "proscons/ashby-my.co"]);
    assert.match(fs.readFileSync(file, "utf8"), /^# my\.co$/m);
    assert.deepEqual(fs.readdirSync(path.join(dir, "companies")), ["ashby-my-co.md"]);
    assert.deepEqual(
      db
        .prepare("SELECT company_id, file FROM dossiers")
        .all()
        .map((row) => ({ ...row })),
      [{ company_id: ownerId, file: "ashby-my-co.md" }],
    );
    const reason = "dossier file ashby-my-co.md already belongs to [my.co]";
    const [entry] = researchQueue(db);
    assert.equal(entry?.companyId, otherId);
    assert.equal(entry.attempts, 1);
    assert.equal(entry.lastError, reason);
    assert.equal(outcome.researched, 1);
    assert.deepEqual(outcome.failures, [{ company: "my_co", reason }]);
    assert.match(outcome.stderr, /^Research failed for \[my_co\]: /m);
  });

  test("an error that is not a ClaudeError ends the run", async () => {
    qualifying("n8n");
    const claude = fakeClaude({ "research/ashby-n8n": new Error("bug") });
    await assert.rejects(research(claude), /bug/);
  });
});

describe("runResearch: outcome and progress", () => {
  test("counts one full research, one pros-and-cons update, one failure and two waiting", async () => {
    qualifying("full", uniform(5));
    const { companyId } = qualifying("profile", uniform(4));
    researched(companyId, "profile", 10, "An older profile.");
    qualifying("broken", uniform(3));
    qualifying("wait1", uniform(2));
    qualifying("wait2", uniform(1));
    const claude = fakeClaude({ "research/ashby-broken": new ClaudeError("no answer") });
    const outcome = await research(claude, 3);

    assert.equal(outcome.researched, 1);
    assert.equal(outcome.prosConsOnly, 1);
    assert.equal(outcome.waiting, 2);
    assert.deepEqual(outcome.failures, [{ company: "broken", reason: "no answer" }]);
    assert.deepEqual(outcome.dossiers, [
      { company: "full", file: dossierFile("full") },
      { company: "profile", file: dossierFile("profile") },
    ]);
    assert.deepEqual(outcome.stderr.match(/^Researching .*$/gm), [
      "Researching [full] (1/3)...",
      "Researching [profile] (2/3)...",
      "Researching [broken] (3/3)...",
    ]);
    assert.match(outcome.stderr, /^Research failed for \[broken\]: no answer$/m);
  });

  test("the progress and failure lines on stderr have no control or bidi character from remote text", async () => {
    const { companyId } = qualifying("broken");
    db.prepare("UPDATE companies SET name = ? WHERE id = ?").run(
      "Bro\u001b[2Jken\u202e",
      companyId,
    );
    const claude = fakeClaude({
      "research/ashby-broken": new ClaudeError("bad\u0007 answer\u2066"),
    });

    const outcome = await research(claude, 1);

    assert.match(outcome.stderr, /^Researching \[Bro \[2Jken \] \(1\/1\)\.\.\.$/m);
    assert.match(outcome.stderr, /^Research failed for \[Bro \[2Jken \]: bad {2}answer $/m);
  });
});
