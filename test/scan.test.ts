import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ClaudeError, type RunClaude } from "../src/claude.ts";
import { openDb, storeDossier } from "../src/db.ts";
import { createFixtureFetchText, FetchError, type FetchText } from "../src/fetch.ts";
import { loadFilterConfig } from "../src/filter.ts";
import { ECB_RATES_URL } from "../src/fx.ts";
import { loadRadarConfig } from "../src/radar.ts";
import { findingsHash, prosConsHash } from "../src/research.ts";
import { runScan } from "../src/scan.ts";
import { loadScoreConfig, type ScoreConfig } from "../src/score.ts";
import type { WatchlistEntry } from "../src/watchlist.ts";
import { isControl } from "../src/printable.ts";

const fixturesDir = path.join(import.meta.dirname, "fixtures");
const fixtureFetchText = createFixtureFetchText(fixturesDir);
const filterConfig = loadFilterConfig(path.join(fixturesDir, "filter.json"));
const radarConfig = loadRadarConfig(path.join(fixturesDir, "radar.json"));
const ecbXml = fs.readFileSync(path.join(fixturesDir, "ecb", "eurofxref-daily.xml"), "utf8");

const T1 = "2026-12-01T08:00:00.000Z";
const T2 = "2026-12-02T08:00:00.000Z";
const T3 = "2026-12-03T08:00:00.000Z";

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

const at = (time: string) => () => time;

const scoreConfig = loadScoreConfig(path.join(fixturesDir, "score.json"));

const RATINGS = { stack: 4, salary: 3, stability: 4, remote_culture: 5 };

/** A valid score answer; `disqualifiers` lists names, each with a reason. */
function answer(disqualifiers: string[] = [], ratings: Record<string, unknown> = RATINGS) {
  return {
    ratings: Object.fromEntries(
      Object.entries(ratings).map(([criterion, rating]) => [
        criterion,
        { rating, reason: `Reason for ${criterion}.` },
      ]),
    ),
    disqualifiers: disqualifiers.map((name) => ({ name, reason: `Reason for ${name}.` })),
  };
}

interface ClaudeCall {
  prompt: string;
  model: string;
  tools: string[];
  timeoutMs: number | undefined;
}

/**
 * A fake `runClaude` that records each call and answers through `respond` (a valid score by
 * default); a thrown error is passed on as the call's failure.
 */
function fakeClaude(respond: (prompt: string) => unknown = () => answer()) {
  const calls: ClaudeCall[] = [];
  const run: RunClaude = (prompt, { model, tools, parse, timeoutMs }) => {
    calls.push({ prompt, model, tools, timeoutMs });
    try {
      return Promise.resolve(parse(respond(prompt)));
    } catch (error) {
      return Promise.reject(
        error instanceof ClaudeError ? error : new ClaudeError(String(error), { cause: error }),
      );
    }
  };
  return { run, calls };
}

type ScanArgs = Parameters<typeof runScan>[0];

type Defaulted =
  | "filter"
  | "radar"
  | "runClaude"
  | "scoreConfig"
  | "extras"
  | "profile"
  | "stderr"
  | "discoveryConfig";

/**
 * `runScan` with the fixture filter, radar and score configs, no extra sections, a profile and a valid fake
 * Claude.
 */
const scan = (options: Omit<ScanArgs, Defaulted> & Partial<Pick<ScanArgs, Defaulted>>) =>
  runScan({
    filter: filterConfig,
    radar: radarConfig,
    runClaude: fakeClaude().run,
    scoreConfig,
    extras: [],
    profile: "I write TypeScript.",
    stderr: () => undefined,
    discoveryConfig: { sources: [], limit: 0 },
    ...options,
  });

function company(slug: string, name = slug): WatchlistEntry {
  return { name, ats: "ashby", slug };
}

/** An Ashby job that passes the fixture filter unless `extra` changes it. */
function job(
  id: string,
  title = `Backend Engineer ${id}`,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title,
    isListed: true,
    jobUrl: `https://jobs.ashbyhq.com/acme/${id}`,
    location: "Spain",
    workplaceType: "Remote",
    ...extra,
  };
}

const pay = (summary: string) => ({ compensation: { compensationTierSummary: summary } });

/**
 * A `fetchText` that answers each board slug with the given jobs, or throws the given error.
 * The ECB request gets the recorded rates unless `ecb` is an error or a body.
 */
function boards(
  answers: Record<string, Record<string, unknown>[] | Error>,
  ecb: Error | string = ecbXml,
): FetchText {
  return (url) => {
    if (url === ECB_RATES_URL)
      return ecb instanceof Error ? Promise.reject(ecb) : Promise.resolve(ecb);
    const slug = decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "");
    const answer = answers[slug];
    if (answer === undefined) return Promise.reject(new Error(`unexpected request ${url}`));
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(JSON.stringify({ apiVersion: "1", jobs: answer }));
  };
}

function offerRow(atsId: string): Record<string, unknown> | undefined {
  const row = db
    .prepare("SELECT title, url, locations, last_seen_at, gone_at FROM offers WHERE ats_id = ?")
    .get(atsId);
  return row && { ...row };
}

function offerCount(): number {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM offers").get()?.n);
}

function read(result: Awaited<ReturnType<typeof runScan>>, slug: string) {
  const entry = result.companies.find((item) => item.slug === slug);
  assert.ok(entry, `no result for ${slug}`);
  assert.equal(entry.status, "read", `${slug} failed`);
  return entry;
}

const titles = (offers: { title: string }[]) => offers.map((offer) => offer.title);

describe("runScan: new offers and repeated scans", () => {
  test("the first run stores every listed offer and reports each as new", async () => {
    const result = await scan({
      watchlist: [company("n8n"), company("resend", "Resend")],
      fetchText: fixtureFetchText,
      db,
      now: at(T1),
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(
      result.companies.map((item) => item.name),
      ["n8n", "Resend"],
    );
    const n8n = read(result, "n8n");
    assert.equal(n8n.open, 2);
    assert.deepEqual(n8n.new, []);
    assert.deepEqual([n8n.gone, n8n.back], [[], []]);
    const resend = read(result, "resend");
    assert.deepEqual(titles(resend.new), ["Backend Engineer"]);
    assert.equal(resend.new[0]?.url.startsWith("https://jobs.ashbyhq.com/resend/"), true);
    assert.equal(offerCount(), 4, "the unlisted resend job is not stored");
    assert.deepEqual(offerRow("24ad7d68-fac9-476c-b9fa-3410d73a6d7d"), {
      title: "Staff Platform Engineer, Agentic Engineering",
      url: "https://jobs.ashbyhq.com/n8n/24ad7d68-fac9-476c-b9fa-3410d73a6d7d",
      locations: JSON.stringify(["Germany", "Bosnia", "Romania"]),
      last_seen_at: T1,
      gone_at: null,
    });
  });

  test("a second run on the same responses reports nothing, exits 0 and updates last-seen", async () => {
    const watchlist = [company("n8n"), company("resend")];
    await scan({ watchlist, fetchText: fixtureFetchText, db, now: at(T1) });

    const result = await scan({ watchlist, fetchText: fixtureFetchText, db, now: at(T2) });

    assert.equal(result.exitCode, 0);
    for (const slug of ["n8n", "resend"]) {
      const entry = read(result, slug);
      assert.deepEqual([entry.new, entry.gone, entry.back], [[], [], []], slug);
    }
    assert.equal(read(result, "n8n").open, 2);
    assert.equal(offerCount(), 4);
    const row = db
      .prepare("SELECT first_seen_at, last_seen_at FROM offers WHERE ats_id = ?")
      .get("24ad7d68-fac9-476c-b9fa-3410d73a6d7d");
    assert.deepEqual({ ...row }, { first_seen_at: T1, last_seen_at: T2 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 2);
  });

  test("one more offer on the board is reported new, the known ones are not", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b")] }),
      db,
      now: at(T1),
    });

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b"), job("c")] }),
      db,
      now: at(T2),
    });

    assert.deepEqual(titles(read(result, "acme").new), ["Backend Engineer c"]);
  });

  test("a company's writes are one transaction: a failing write leaves no partial rows", async () => {
    db.exec(`CREATE TRIGGER fail_on_boom BEFORE INSERT ON offers WHEN NEW.ats_id = 'boom'
             BEGIN SELECT RAISE(ABORT, 'boom'); END`);

    await assert.rejects(
      scan({
        watchlist: [company("first"), company("second")],
        fetchText: boards({ first: [job("a")], second: [job("b"), job("boom")] }),
        db,
        now: at(T1),
      }),
      /boom/,
    );

    assert.ok(offerRow("a"), "the company finished before the failure keeps its offers");
    assert.equal(offerRow("b"), undefined);
    const slugs = db.prepare("SELECT ats_slug FROM companies").all();
    assert.deepEqual(
      slugs.map((row) => row.ats_slug),
      ["first"],
    );
  });
});

describe("runScan: gone and reappeared offers", () => {
  test("an offer missing from the board is reported gone and keeps its row", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a", "Backend Alpha"), job("b", "Backend Beta")] }),
      db,
      now: at(T1),
    });

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a", "Backend Alpha")] }),
      db,
      now: at(T2),
    });

    const acme = read(result, "acme");
    assert.equal(acme.open, 1);
    assert.deepEqual(titles(acme.gone), ["Backend Beta"]);
    assert.deepEqual([acme.new, acme.back], [[], []]);
    assert.equal(offerRow("b")?.gone_at, T2);
    assert.equal(offerRow("b")?.last_seen_at, T1);
    assert.equal(offerRow("a")?.gone_at, null);
  });

  test("a gone offer listed again is reported back and open again", async () => {
    const both = boards({ acme: [job("a", "Backend Alpha"), job("b", "Backend Beta")] });
    await scan({ watchlist: [company("acme")], fetchText: both, db, now: at(T1) });
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a", "Backend Alpha")] }),
      db,
      now: at(T2),
    });

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: both,
      db,
      now: at(T3),
    });

    const acme = read(result, "acme");
    assert.deepEqual(titles(acme.back), ["Backend Beta"]);
    assert.deepEqual(acme.back[0]?.url, "https://jobs.ashbyhq.com/acme/b");
    assert.deepEqual([acme.new, acme.gone], [[], []]);
    assert.equal(acme.open, 2);
    assert.equal(offerRow("b")?.gone_at, null);
    assert.equal(offerRow("b")?.last_seen_at, T3);
  });

  test("an offer already gone is not reported gone again", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b")] }),
      db,
      now: at(T1),
    });
    const onlyA = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText: onlyA, db, now: at(T2) });

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: onlyA,
      db,
      now: at(T3),
    });

    assert.deepEqual(read(result, "acme").gone, []);
    assert.equal(offerRow("b")?.gone_at, T2);
  });

  test("a board with an empty jobs array marks all open offers gone", async () => {
    await scan({
      watchlist: [company("acme"), company("other")],
      fetchText: boards({
        acme: [job("a", "Backend Alpha"), job("b", "Backend Beta")],
        other: [job("o")],
      }),
      db,
      now: at(T1),
    });

    const result = await scan({
      watchlist: [company("acme"), company("other")],
      fetchText: boards({ acme: [], other: [job("o")] }),
      db,
      now: at(T2),
    });

    const acme = read(result, "acme");
    assert.equal(result.exitCode, 0);
    assert.equal(acme.open, 0);
    assert.deepEqual(titles(acme.gone), ["Backend Alpha", "Backend Beta"]);
    assert.equal(offerRow("a")?.gone_at, T2);
    assert.equal(offerRow("o")?.gone_at, null, "another company's offers are not touched");
  });
});

describe("runScan: failing companies", () => {
  test("a 404 and a broken shape are reported, their offers stay unchanged, exit code 2", async () => {
    const watchlist = [
      company("n8n"),
      company("broken-shape", "Broken Shape"),
      company("missing", "Missing"),
      company("resend", "Resend"),
    ];
    await scan({
      watchlist,
      fetchText: boards({
        n8n: [],
        resend: [],
        "broken-shape": [job("broken-1")],
        missing: [job("missing-1")],
      }),
      db,
      now: at(T1),
    });

    const result = await scan({ watchlist, fetchText: fixtureFetchText, db, now: at(T2) });

    assert.equal(result.exitCode, 2);
    const failed = result.companies.filter((item) => item.status === "failed");
    assert.deepEqual(
      failed.map((item) => [item.name, item.reason]),
      [
        ["Broken Shape", "Unexpected response shape: jobs must be an array"],
        ["Missing", "HTTP 404"],
      ],
    );
    for (const atsId of ["broken-1", "missing-1"]) {
      assert.equal(offerRow(atsId)?.gone_at, null, `${atsId} is not marked gone`);
      assert.equal(offerRow(atsId)?.last_seen_at, T1, `${atsId} is not touched`);
    }
    assert.equal(read(result, "n8n").rejected, 2, "companies after a failure are scanned");
    assert.equal(read(result, "resend").new.length, 1);
  });

  test("a network error is reported as a failed company with its reason", async () => {
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: new FetchError("Network error: ECONNRESET", {}) }),
      db,
      now: at(T1),
    });

    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.companies, [
      {
        name: "acme",
        ats: "ashby",
        slug: "acme",
        status: "failed",
        reason: "Network error: ECONNRESET",
      },
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM companies").get()?.n, 0);
  });
});

describe("runScan: scan records", () => {
  function clock(...times: string[]): () => string {
    let index = 0;
    return () => times[Math.min(index++, times.length - 1)] ?? "";
  }

  const scans = () =>
    db
      .prepare("SELECT started_at, finished_at, fixtures, exit_code FROM scans ORDER BY id")
      .all()
      .map((row) => ({ ...row }));

  test("each run is recorded with start, finish, fixtures flag and exit code", async () => {
    await scan({
      watchlist: [company("n8n")],
      fetchText: fixtureFetchText,
      db,
      now: clock(T1, T1, T2),
      fixtures: true,
    });
    await scan({
      watchlist: [company("missing")],
      fetchText: boards({ missing: new FetchError("HTTP 404", { status: 404 }) }),
      db,
      now: clock(T2, T3),
    });

    assert.deepEqual(scans(), [
      { started_at: T1, finished_at: T2, fixtures: 1, exit_code: 0 },
      { started_at: T2, finished_at: T3, fixtures: 0, exit_code: 2 },
    ]);
  });

  test("a scan that cannot finish is recorded with exit code 1 and the error is raised", async () => {
    await assert.rejects(
      scan({
        watchlist: [company("acme")],
        fetchText: boards({ acme: new Error("disk on fire") }),
        db,
        now: clock(T1, T2),
      }),
      /disk on fire/,
    );

    assert.deepEqual(scans(), [{ started_at: T1, finished_at: T2, fixtures: 0, exit_code: 1 }]);
  });
});

function verdictRow(atsId: string) {
  const row = db
    .prepare("SELECT filter_verdict, filter_reasons, filtered_at FROM offers WHERE ats_id = ?")
    .get(atsId);
  assert.ok(row, `no offer ${atsId}`);
  return {
    verdict: row.filter_verdict,
    reasons: JSON.parse(String(row.filter_reasons)) as { rule: string; outcome: string }[],
    filteredAt: row.filtered_at,
  };
}

const ruleOutcomes = (atsId: string) =>
  verdictRow(atsId).reasons.map((reason) => `${reason.rule}:${reason.outcome}`);

describe("runScan: hard filter verdicts", () => {
  test("the rates are the first request, before any board", async () => {
    const requests: string[] = [];
    const fetchText: FetchText = (url) => {
      requests.push(url);
      return fixtureFetchText(url);
    };

    const result = await scan({
      watchlist: [company("n8n"), company("resend")],
      fetchText,
      db,
      now: at(T1),
    });

    assert.equal(requests[0], ECB_RATES_URL);
    assert.equal(requests.filter((url) => url === ECB_RATES_URL).length, 1);
    assert.equal(requests.length, 3);
    assert.equal(result.rates.status, "read");
    assert.match(JSON.stringify(result.rates), /^\{"status":"read","date":"\d{4}-\d{2}-\d{2}"\}$/);
  });

  test("fixture boards: Resend Backend Engineer passes with unknowns, both n8n offers are rejected", async () => {
    const result = await scan({
      watchlist: [company("n8n"), company("resend", "Resend")],
      fetchText: fixtureFetchText,
      db,
      now: at(T1),
    });

    const resend = read(result, "resend");
    assert.deepEqual(titles(resend.new), ["Backend Engineer"]);
    assert.equal(resend.pass, 1);
    assert.equal(resend.rejected, 1, "Security Engineer is rejected by the title rule");
    const backend = db
      .prepare("SELECT ats_id FROM offers WHERE title = 'Backend Engineer'")
      .get()?.ats_id;
    assert.equal(verdictRow(String(backend)).verdict, "pass");
    assert.deepEqual(ruleOutcomes(String(backend)), ["level:unknown", "salary:unknown"]);
    assert.equal(verdictRow(String(backend)).filteredAt, T1);

    const n8n = read(result, "n8n");
    assert.equal(n8n.open, 2);
    assert.equal(n8n.pass, 0);
    assert.equal(n8n.rejected, 2);
    const rows = db
      .prepare(
        "SELECT ats_id, filter_verdict FROM offers WHERE company_id = (SELECT id FROM companies WHERE ats_slug = 'n8n')",
      )
      .all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.filter_verdict, "reject");
      assert.ok(ruleOutcomes(String(row.ats_id)).includes("location:reject"));
    }
  });

  test("offers are stored whatever their verdict", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({
        acme: [job("a"), job("h", "Backend Engineer H", { workplaceType: "Hybrid" })],
      }),
      db,
      now: at(T1),
    });

    assert.equal(verdictRow("a").verdict, "pass");
    assert.equal(verdictRow("h").verdict, "reject");
    assert.deepEqual(ruleOutcomes("h"), ["remote:reject", "level:unknown", "salary:unknown"]);
  });

  test("a changed threshold recomputes the verdict of a stored offer on the same responses", async () => {
    const fetchText = boards({ acme: [job("p", "Senior Backend Engineer", pay("€50K – €65K"))] });
    const first = await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

    assert.equal(verdictRow("p").verdict, "reject");
    assert.deepEqual(ruleOutcomes("p"), ["salary:reject"]);
    assert.equal(read(first, "acme").rejected, 1);

    const lowered = { ...radarConfig, salary: { ...radarConfig.salary, minPerYear: 60000 } };
    const second = await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      radar: lowered,
    });

    assert.equal(verdictRow("p").verdict, "pass");
    assert.deepEqual(verdictRow("p").reasons, []);
    assert.equal(verdictRow("p").filteredAt, T2);
    const acme = read(second, "acme");
    assert.equal(acme.pass, 1);
    assert.deepEqual(
      [acme.new, acme.back, acme.gone],
      [[], [], []],
      "a flipped verdict is not reported",
    );
  });

  test("a company whose board fails keeps its earlier verdicts", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a")] }),
      db,
      now: at(T1),
    });
    const strict = { ...filterConfig, title: { keywords: ["nothing"], exclude: [] } };

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: new FetchError("HTTP 500", { status: 500 }) }),
      db,
      now: at(T2),
      filter: strict,
    });

    assert.equal(result.exitCode, 2);
    assert.equal(verdictRow("a").verdict, "pass");
    assert.deepEqual(ruleOutcomes("a"), ["level:unknown", "salary:unknown"]);
    assert.equal(verdictRow("a").filteredAt, T1);
  });
});

describe("runScan: Greenhouse, Lever and Workable boards", () => {
  const entry = (ats: WatchlistEntry["ats"], slug: string, name = slug): WatchlistEntry => ({
    name,
    ats,
    slug,
  });

  const greenhouseJob = (id: number, location: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: `Backend Engineer ${String(id)}`,
    absolute_url: `https://job-boards.greenhouse.io/acme/jobs/${String(id)}`,
    location: { name: location },
    ...extra,
  });

  const leverPosting = (id: string, workplaceType: string) => ({
    id,
    text: `Backend Engineer ${id}`,
    hostedUrl: `https://jobs.lever.co/acme/${id}`,
    categories: { location: "Spain" },
    workplaceType,
  });

  /** Answers each ATS host with its own body and the ECB request with the recorded rates. */
  function hosts(bodies: Partial<Record<WatchlistEntry["ats"], unknown>>): FetchText {
    return (url) => {
      if (url === ECB_RATES_URL) return Promise.resolve(ecbXml);
      const host = new URL(url).hostname;
      const ats = host.includes("greenhouse")
        ? "greenhouse"
        : host.includes("lever")
          ? "lever"
          : host.includes("workable")
            ? "workable"
            : null;
      const body = ats === null ? undefined : bodies[ats];
      if (body === undefined) return Promise.reject(new Error(`unexpected request ${url}`));
      return Promise.resolve(JSON.stringify(body));
    };
  }

  test("offers from each new ATS are stored with their ats", async () => {
    const result = await scan({
      watchlist: [
        entry("greenhouse", "gitlab", "GitLab"),
        entry("lever", "spotify", "Spotify"),
        entry("workable", "huggingface", "Hugging Face"),
      ],
      fetchText: fixtureFetchText,
      db,
      now: at(T1),
    });

    assert.equal(result.exitCode, 0);
    const stored = db
      .prepare(
        "SELECT c.ats AS ats, COUNT(*) AS n FROM offers o JOIN companies c ON c.id = o.company_id GROUP BY c.ats ORDER BY c.ats",
      )
      .all()
      .map((row) => [row.ats, row.n]);
    assert.deepEqual(stored, [
      ["greenhouse", 3],
      ["lever", 3],
      ["workable", 3],
    ]);
  });

  test("the verdict scenarios hold for each ATS", async () => {
    const watchlist = [
      entry("greenhouse", "acme", "GH"),
      entry("lever", "acme", "LV"),
      entry("workable", "acme", "WK"),
    ];
    await scan({
      watchlist,
      fetchText: hosts({
        greenhouse: {
          jobs: [greenhouseJob(1, "Remote, EMEA"), greenhouseJob(2, "Madrid, Spain")],
        },
        lever: [leverPosting("hybrid-1", "hybrid"), leverPosting("unspec-1", "unspecified")],
        workable: {
          jobs: [
            {
              shortcode: "WKOFF00001",
              title: "Backend Engineer",
              url: "https://apply.workable.com/j/WKOFF00001",
              telecommuting: false,
              locations: [{ country: "Spain", city: "Madrid", hidden: false }],
            },
          ],
        },
      }),
      db,
      now: at(T1),
    });

    assert.deepEqual(ruleOutcomes("1"), ["level:unknown", "salary:unknown"]);
    assert.equal(verdictRow("1").verdict, "pass");
    assert.deepEqual(ruleOutcomes("2"), ["remote:unknown", "level:unknown", "salary:unknown"]);
    assert.equal(verdictRow("2").verdict, "pass");
    assert.equal(verdictRow("hybrid-1").verdict, "reject");
    assert.equal(ruleOutcomes("hybrid-1")[0], "remote:reject");
    assert.deepEqual(ruleOutcomes("unspec-1"), [
      "remote:unknown",
      "level:unknown",
      "salary:unknown",
    ]);
    assert.equal(verdictRow("WKOFF00001").verdict, "reject");
    assert.equal(ruleOutcomes("WKOFF00001")[0], "remote:reject");
  });

  test("a GitLab-style multi-location string passes the location rule through its Spain part", async () => {
    await scan({
      watchlist: [entry("greenhouse", "acme")],
      fetchText: hosts({
        greenhouse: { jobs: [greenhouseJob(7, "Remote, Canada; Remote, Spain")] },
      }),
      db,
      now: at(T1),
    });

    assert.equal(verdictRow("7").verdict, "pass");
    assert.ok(!ruleOutcomes("7").some((outcome) => outcome.startsWith("location:")));
  });

  test("the recorded GitLab Spain job passes the location rule", async () => {
    await scan({
      watchlist: [entry("greenhouse", "gitlab", "GitLab")],
      fetchText: fixtureFetchText,
      db,
      now: at(T1),
    });

    assert.equal(verdictRow("8773028002").verdict, "pass");
    assert.ok(!ruleOutcomes("8773028002").some((outcome) => outcome.startsWith("location:")));
  });

  test("a Lever posting with an http hostedUrl fails the company and writes nothing for it", async () => {
    const result = await scan({
      watchlist: [entry("lever", "acme", "LV")],
      fetchText: hosts({
        lever: [
          leverPosting("ok-1", "remote"),
          { ...leverPosting("plain-1", "remote"), hostedUrl: "http://jobs.lever.co/acme/plain-1" },
        ],
      }),
      db,
      now: at(T1),
    });

    assert.equal(result.exitCode, 2);
    const failed = result.companies.find((item) => item.status === "failed");
    assert.ok(failed?.status === "failed");
    assert.equal(failed.ats, "lever");
    assert.match(failed.reason, /Unexpected response shape/);
    assert.equal(offerCount(), 0);
  });

  test("a Greenhouse board that turns to a broken shape keeps its offers and verdicts, exit code 2", async () => {
    const watchlist = [entry("greenhouse", "broken-shape", "Broken Greenhouse")];
    await scan({
      watchlist,
      fetchText: hosts({ greenhouse: { jobs: [greenhouseJob(5, "Remote, EMEA")] } }),
      db,
      now: at(T1),
    });

    const result = await scan({ watchlist, fetchText: fixtureFetchText, db, now: at(T2) });

    assert.equal(result.exitCode, 2);
    const failed = result.companies.find((item) => item.status === "failed");
    assert.ok(failed?.status === "failed");
    assert.equal(failed.ats, "greenhouse");
    assert.match(failed.reason, /^Unexpected response shape/);
    assert.equal(offerRow("5")?.gone_at, null);
    assert.equal(offerRow("5")?.last_seen_at, T1);
    assert.equal(verdictRow("5").verdict, "pass");
    assert.equal(verdictRow("5").filteredAt, T1);
  });
});

describe("runScan: ECB rates failure", () => {
  const mixed = {
    acme: [
      job("usd", "Senior Backend Engineer USD", pay("$150K – $200K")),
      job("eur", "Senior Backend Engineer EUR", pay("€50K – €65K")),
    ],
  };

  for (const [name, ecb, reason] of [
    ["an HTTP error", new FetchError("HTTP 503", { status: 503 }), /"reason":"HTTP 503"/],
    [
      "a body that is not the rates",
      "<html>Service unavailable</html>",
      /"reason":"Unexpected rates response/,
    ],
  ] as const) {
    test(`${name}: boards are still read, the scan exits 2 and records it`, async () => {
      const requests: string[] = [];
      const answer = boards(mixed, ecb);
      const fetchText: FetchText = (url) => {
        requests.push(url);
        return answer(url);
      };

      const result = await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

      assert.equal(requests.length, 2, "the rates request and the board request");
      assert.equal(read(result, "acme").open, 2);
      assert.equal(result.rates.status, "failed");
      assert.match(JSON.stringify(result.rates), reason);
      assert.equal(result.exitCode, 2);
      assert.equal(db.prepare("SELECT exit_code FROM scans").get()?.exit_code, 2);
      assert.deepEqual(ruleOutcomes("usd"), ["salary:unknown"]);
      assert.equal(verdictRow("usd").verdict, "pass");
      assert.deepEqual(ruleOutcomes("eur"), ["salary:reject"]);
      assert.equal(verdictRow("eur").verdict, "reject");
    });
  }

  test("with the rates read, the USD range is converted and passes", async () => {
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards(mixed),
      db,
      now: at(T1),
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(ruleOutcomes("usd"), []);
  });
});

describe("runScan: gone and reappeared offers under the filter", () => {
  const passing = job("a", "Backend Engineer A");
  const rejected = job("r", "Backend Engineer R", { workplaceType: "OnSite" });

  test("a rejected offer that leaves the board is marked gone but not reported", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [passing, rejected] }),
      db,
      now: at(T1),
    });

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [] }),
      db,
      now: at(T2),
    });

    assert.deepEqual(titles(read(result, "acme").gone), ["Backend Engineer A"]);
    assert.equal(offerRow("r")?.gone_at, T2);
    assert.equal(offerRow("a")?.gone_at, T2);
  });

  test("a gone offer with no stored verdict is reported gone", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [passing] }),
      db,
      now: at(T1),
    });
    db.exec("UPDATE offers SET filter_verdict = NULL, filter_reasons = NULL, filtered_at = NULL");

    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [] }),
      db,
      now: at(T2),
    });

    assert.deepEqual(titles(read(result, "acme").gone), ["Backend Engineer A"]);
  });

  test("a rejected offer that reappears is counted as rejected, not listed as back", async () => {
    const both = boards({ acme: [passing, rejected] });
    await scan({ watchlist: [company("acme")], fetchText: both, db, now: at(T1) });
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [] }),
      db,
      now: at(T2),
    });

    const result = await scan({ watchlist: [company("acme")], fetchText: both, db, now: at(T3) });

    const acme = read(result, "acme");
    assert.deepEqual(titles(acme.back), ["Backend Engineer A"]);
    assert.equal(acme.rejected, 1);
    assert.equal(acme.open, 2);
    assert.equal(acme.pass, 1);
    assert.equal(offerRow("r")?.gone_at, null);
  });
});

const scoreRow = (atsId: string): Record<string, unknown> | undefined => {
  const row = db
    .prepare(
      `SELECT s.ratings, s.disqualifiers, s.disqualified, s.model, s.scored_at FROM scores s
       JOIN offers o ON o.id = s.offer_id WHERE o.ats_id = ?`,
    )
    .get(atsId);
  return row && { ...row };
};

const scoreCount = () => Number(db.prepare("SELECT COUNT(*) AS n FROM scores").get()?.n);

describe("runScan: scoring", () => {
  test("scores passing offers with Sonnet and no tools, offer text in the data block", async () => {
    const claude = fakeClaude();
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({
        acme: [job("a"), job("h", "Backend Engineer H", { workplaceType: "Hybrid" })],
      }),
      db,
      now: at(T1),
      runClaude: claude.run,
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.scoring, {
      scored: 1,
      waiting: 0,
      disqualified: 0,
      failures: [],
      profileMissing: false,
    });
    assert.equal(claude.calls.length, 1, "the rejected offer is not scored");
    const [call] = claude.calls;
    assert.ok(call);
    assert.equal(call.model, "sonnet");
    assert.deepEqual(call.tools, []);
    assert.equal(call.timeoutMs, undefined, "scoring keeps the default time limit");
    const { prompt } = call;
    const block = prompt.slice(prompt.indexOf("<offer_data>"), prompt.indexOf("</offer_data>"));
    assert.ok(block.includes("Backend Engineer a"));
    assert.ok(prompt.includes("I write TypeScript."));
    const row = scoreRow("a");
    assert.equal(row?.disqualified, 0);
    assert.equal(row.model, "sonnet");
    assert.equal(row.scored_at, T1);
    assert.deepEqual((JSON.parse(String(row.ratings)) as Record<string, unknown>).stack, {
      rating: 4,
      reason: "Reason for stack.",
    });
    assert.equal(read(result, "acme").new[0]?.score, 79);
  });

  test("a score lacking a configured criterion shows no weighted score in the summary", async () => {
    // Stores ratings for two criteria only, as a score made with other criteria would have.
    const otherCriteria = (() =>
      Promise.resolve(answer([], { stack: 4, salary: 3 }))) as unknown as RunClaude;
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a")] }),
      db,
      now: at(T1),
      runClaude: otherCriteria,
    });
    assert.equal(result.scoring.scored, 1);
    assert.deepEqual(read(result, "acme").new, [
      { title: "Backend Engineer a", url: "https://jobs.ashbyhq.com/acme/a" },
    ]);
  });

  test("an unchanged offer is not sent again; a changed profile rescores it", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

    const same = fakeClaude();
    const second = await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      runClaude: same.run,
    });
    assert.equal(same.calls.length, 0);
    assert.equal(second.scoring.scored, 0);

    const edited = fakeClaude();
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T3),
      runClaude: edited.run,
      profile: "I write TypeScript and Python.",
    });
    assert.equal(edited.calls.length, 1);
    assert.equal(scoreRow("a")?.scored_at, T3);
  });

  test("changed weights do not rescore; a changed salary target does", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

    // The same criteria in the same order; only the weights move (still summing to 100).
    const criteria = scoreConfig.criteria.map((c, index) => ({
      ...c,
      weight: index === 0 ? c.weight + 10 : index === 1 ? c.weight - 10 : c.weight,
    }));
    const reweighted = fakeClaude();
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      runClaude: reweighted.run,
      scoreConfig: { ...scoreConfig, criteria },
    });
    assert.equal(reweighted.calls.length, 0);

    const salary = { ...radarConfig.salary, targetPerYear: 120000 };
    const retargeted = fakeClaude();
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T3),
      runClaude: retargeted.run,
      radar: { ...radarConfig, salary },
    });
    assert.equal(retargeted.calls.length, 1);
  });

  test("an added criterion or a changed disqualifier description rescores", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

    const [first, ...rest] = scoreConfig.criteria;
    assert.ok(first && first.weight >= 10);
    const added: ScoreConfig = {
      ...scoreConfig,
      criteria: [
        { ...first, weight: first.weight - 10 },
        ...rest,
        { key: "learning", description: "what the candidate would learn", weight: 10 },
      ],
    };
    const withLearning = fakeClaude(() => answer([], { ...RATINGS, learning: 4 }));
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      runClaude: withLearning.run,
      scoreConfig: added,
    });
    assert.equal(withLearning.calls.length, 1);
    assert.match(
      withLearning.calls[0]?.prompt ?? "",
      /^- learning: what the candidate would learn$/m,
    );
    assert.equal(scoreRow("a")?.scored_at, T2);

    const disqualifiers = added.disqualifiers.map((d) => ({ ...d, description: "any travel" }));
    const redescribed = fakeClaude(() => answer([], { ...RATINGS, learning: 4 }));
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T3),
      runClaude: redescribed.run,
      scoreConfig: { ...added, disqualifiers },
    });
    assert.equal(redescribed.calls.length, 1);
    assert.equal(scoreRow("a")?.scored_at, T3);
  });

  test("a changed country in radar.json rescores the offer", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });

    const moved = fakeClaude();
    await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      runClaude: moved.run,
      radar: { ...radarConfig, country: { code: "XX", name: "Elsewhere" } },
    });
    assert.equal(moved.calls.length, 1);
  });

  test("a changed description rescores the offer", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a")] }),
      db,
      now: at(T1),
    });
    const claude = fakeClaude();
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a", undefined, { descriptionPlain: "New text." })] }),
      db,
      now: at(T2),
      runClaude: claude.run,
    });
    assert.equal(claude.calls.length, 1);
  });

  test("the limit is respected, newest first, and the rest wait without raising the exit code", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("old")] }),
      db,
      now: at(T1),
      scoreConfig: { ...scoreConfig, limit: 0 },
    });
    const claude = fakeClaude();
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("old"), job("new1"), job("new2")] }),
      db,
      now: at(T2),
      runClaude: claude.run,
      scoreConfig: { ...scoreConfig, limit: 2 },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(claude.calls.length, 2);
    assert.equal(result.scoring.scored, 2);
    assert.equal(result.scoring.waiting, 1);
    assert.equal(scoreRow("old"), undefined, "the oldest offer waits");
  });

  test("limit 0 calls nothing and reports every offer as waiting", async () => {
    const claude = fakeClaude();
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b")] }),
      db,
      now: at(T1),
      runClaude: claude.run,
      scoreConfig: { ...scoreConfig, limit: 0 },
    });
    assert.equal(claude.calls.length, 0);
    assert.deepEqual(result.scoring, {
      scored: 0,
      waiting: 2,
      disqualified: 0,
      failures: [],
      profileMissing: false,
    });
    assert.equal(result.exitCode, 0);
  });

  test("an invalid answer keeps the previous score, is logged, counts toward the limit and exits 2", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a")] }),
      db,
      now: at(T1),
    });
    const before = scoreRow("a");

    const claude = fakeClaude(() => answer([], { ...RATINGS, stack: 6 }));
    let stderr = "";
    const result = await scan({
      watchlist: [company("acme", "Acme")],
      fetchText: boards({
        acme: [job("a", undefined, { descriptionPlain: "Changed." }), job("b")],
      }),
      db,
      now: at(T2),
      runClaude: claude.run,
      scoreConfig: { ...scoreConfig, limit: 1 },
      stderr: (text) => {
        stderr += text;
      },
    });

    assert.equal(result.exitCode, 2);
    assert.equal(claude.calls.length, 1);
    assert.equal(result.scoring.scored, 0);
    assert.equal(result.scoring.waiting, 1);
    assert.equal(result.scoring.failures.length, 1);
    assert.match(result.scoring.failures[0]?.label ?? "", /^\[Acme\] Backend Engineer [ab]$/);
    assert.match(result.scoring.failures[0]?.reason ?? "", /stack/);
    assert.match(stderr, /Backend Engineer [ab].*stack/);
    assert.deepEqual(scoreRow("a"), before);
  });

  test("the scoring failure line on stderr has no control or bidi character from remote text", async () => {
    let stderr = "";
    await scan({
      watchlist: [company("acme", "Acme\u001b[2J\u202e")],
      fetchText: boards({ acme: [job("a", "Backend Engineer\u0007\u2066")] }),
      db,
      now: at(T1),
      runClaude: fakeClaude(() => answer([], { ...RATINGS, stack: 6 })).run,
      stderr: (text) => {
        stderr += text;
      },
    });

    assert.match(stderr, /^Scoring failed for \[Acme \[2J \] Backend Engineer {3}\(https:/m);
    assert.ok(stderr.endsWith("\n"));
    for (const line of stderr.slice(0, -1).split("\n")) {
      assert.deepEqual(Array.from(line).filter(isControl), []);
    }
  });

  test("progress lines on stderr come before each board read and each scoring call", async () => {
    const events: string[] = [];
    const claude = fakeClaude();
    const runClaude: RunClaude = (prompt, options) => {
      events.push("scoring call");
      return claude.run(prompt, options);
    };

    await scan({
      watchlist: [company("acme", "Acme\u001b[2J\u202e"), company("beta", "Beta")],
      fetchText: boards({ acme: [job("a", "Backend Engineer\u0007\u2066")], beta: [] }),
      db,
      now: at(T1),
      runClaude,
      stderr: (text) => events.push(text),
    });

    assert.deepEqual(events, [
      "Reading ashby/acme (1/2)...\n",
      "Reading ashby/beta (2/2)...\n",
      "Scoring [Acme [2J ] Backend Engineer   (1/1)...\n",
      "scoring call",
    ]);
  });

  test("runs scoring calls in batches of four and writes each batch in input order before the next", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const claude = fakeClaude((prompt) =>
      prompt.endsWith("score/ashby-c") ? answer([], { ...RATINGS, stack: 6 }) : answer(),
    );
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    // Later calls answer sooner, so the calls end out of input order.
    let scoredBeforeFifthCall: unknown[] = [];
    const runClaude: RunClaude = async (prompt, options) => {
      if (started === 4) scoredBeforeFifthCall = scoredInWriteOrder();
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const wait = 10 - started++;
      for (let turn = 0; turn < wait; turn++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      inFlight--;
      return claude.run(prompt, options);
    };
    let clock = 0;
    const now = () => new Date(Date.UTC(2026, 11, 1, 8, 0, clock++)).toISOString();
    const scoredInWriteOrder = () =>
      db
        .prepare(
          "SELECT o.ats_id FROM scores s JOIN offers o ON o.id = s.offer_id ORDER BY s.scored_at",
        )
        .all()
        .map((row) => row.ats_id);

    const result = await scan({
      watchlist: [company("acme", "Acme")],
      fetchText: boards({ acme: ids.map((id) => job(id)) }),
      db,
      now,
      runClaude,
      stderr: (text) => events.push(text),
    });

    assert.ok(maxInFlight > 1 && maxInFlight <= 4, `max in flight ${String(maxInFlight)}`);
    // Newest first: same first-seen time, so the last inserted offer comes first.
    const order = ["f", "e", "d", "c", "b", "a"];
    assert.deepEqual(
      events.filter((event) => event.startsWith("Scoring [")),
      order.map(
        (id, index) => `Scoring [Acme] Backend Engineer ${id} (${String(index + 1)}/6)...\n`,
      ),
    );
    assert.deepEqual(
      events.filter((event) => event.startsWith("Scoring failed")),
      [
        `Scoring failed for [Acme] Backend Engineer c (https://jobs.ashbyhq.com/acme/c): ${String(result.scoring.failures[0]?.reason)}\n`,
      ],
    );
    assert.equal(result.exitCode, 2);
    assert.equal(result.scoring.scored, 5);
    assert.deepEqual(
      result.scoring.failures.map((failure) => failure.label),
      ["[Acme] Backend Engineer c"],
    );
    assert.deepEqual(scoredInWriteOrder(), ["f", "e", "d", "b", "a"], "written in input order");
    assert.deepEqual(
      scoredBeforeFifthCall,
      ["f", "e", "d"],
      "the first batch of four is written first",
    );
  });

  test("a disqualified offer is stored as such, left out of new and counted", async () => {
    const claude = fakeClaude((prompt) =>
      prompt.includes("score/ashby-d\n") || prompt.endsWith("score/ashby-d")
        ? answer(["travel"])
        : answer(),
    );
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("d"), job("ok")] }),
      db,
      now: at(T1),
      runClaude: claude.run,
    });

    const row = scoreRow("d");
    assert.equal(row?.disqualified, 1);
    assert.deepEqual(JSON.parse(String(row.disqualifiers)), [
      { name: "travel", reason: "Reason for travel." },
    ]);
    assert.deepEqual(titles(read(result, "acme").new), ["Backend Engineer ok"]);
    assert.equal(result.scoring.disqualified, 1);
    assert.equal(result.exitCode, 0);
  });

  test("a disqualified offer that reappears is left out of back and counted", async () => {
    const claude = fakeClaude(() => answer(["intermediary"]));
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("d")] }),
      db,
      now: at(T1),
      runClaude: claude.run,
    });
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [] }),
      db,
      now: at(T2),
      runClaude: claude.run,
    });
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("d")] }),
      db,
      now: at(T3),
      runClaude: claude.run,
    });

    assert.deepEqual(read(result, "acme").back, []);
    assert.equal(result.scoring.disqualified, 1);
  });

  test("a missing profile stores offers, scores nothing, reports it apart from offer failures and exits 2", async () => {
    const claude = fakeClaude();
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b")] }),
      db,
      now: at(T1),
      runClaude: claude.run,
      profile: null,
    });

    assert.equal(offerCount(), 2);
    assert.equal(claude.calls.length, 0);
    assert.equal(scoreCount(), 0);
    assert.equal(result.exitCode, 2);
    assert.equal(result.scoring.profileMissing, true);
    assert.deepEqual(result.scoring.failures, [], "no offer failed");
    assert.equal(result.scoring.waiting, 2, "the offers to score wait");
    assert.deepEqual(titles(read(result, "acme").new), [
      "Backend Engineer a",
      "Backend Engineer b",
    ]);
  });

  test("without a profile, already scored offers are not counted as waiting", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a"), job("b")] }),
      db,
      now: at(T2),
      profile: null,
    });
    assert.equal(result.scoring.waiting, 1);
  });
});

describe("runScan: research queue", () => {
  const queue = () =>
    db
      .prepare(
        "SELECT c.ats_slug, q.reason FROM research_queue q JOIN companies c ON c.id = q.company_id ORDER BY c.ats_slug",
      )
      .all()
      .map((row) => `${String(row.ats_slug)}:${String(row.reason)}`);

  test("queues the company with a scored offer and calls Claude only for scoring", async () => {
    const claude = fakeClaude((prompt) =>
      prompt.endsWith("score/ashby-d") ? answer(["travel"]) : answer(),
    );
    const result = await scan({
      watchlist: [company("acme"), company("other"), company("hybrid")],
      fetchText: boards({
        acme: [job("a")],
        other: [job("d")],
        hybrid: [job("h", "Backend Engineer H", { workplaceType: "Hybrid" })],
      }),
      db,
      now: at(T1),
      runClaude: claude.run,
    });

    assert.deepEqual(queue(), ["acme:offer"]);
    assert.deepEqual(result.research, { queued: 1 });
    assert.equal(result.exitCode, 0);
    assert.equal(claude.calls.length, 2);
    for (const call of claude.calls) {
      assert.equal(call.model, "sonnet");
      assert.match(call.prompt, /\nRecording: score\//);
    }
  });

  test("a company whose only matching offer is gone leaves the queue", async () => {
    await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [job("a")] }),
      db,
      now: at(T1),
    });
    const result = await scan({
      watchlist: [company("acme")],
      fetchText: boards({ acme: [] }),
      db,
      now: at(T2),
    });
    assert.deepEqual(queue(), []);
    assert.deepEqual(result.research, { queued: 0 });
  });

  test("a scan without a profile still queues the company with a scored offer", async () => {
    const fetchText = boards({ acme: [job("a")] });
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1) });
    db.prepare("DELETE FROM research_queue").run();
    const result = await scan({
      watchlist: [company("acme")],
      fetchText,
      db,
      now: at(T2),
      profile: null,
    });
    assert.deepEqual(result.research, { queued: 1 });
  });

  test("a researched company is queued again once research.json gains an extra section", async () => {
    const fetchText = boards({ acme: [job("a")] });
    const profile = "I write TypeScript.";
    await scan({ watchlist: [company("acme")], fetchText, db, now: at(T1), profile });
    const companyId = Number(db.prepare("SELECT id FROM companies").get()?.id);
    const findings = { summary: "Acme.", website: null, sections: {} };
    storeDossier(db, companyId, {
      file: "ashby-acme.md",
      findings,
      findingsHash: findingsHash(
        { name: "acme", ats: "ashby", slug: "acme" },
        radarConfig.country,
        [],
      ),
      findingsAt: T1,
      prosCons: { pros: ["Remote."], cons: ["Small."] },
      prosConsHash: prosConsHash(findings, profile, []),
      prosConsAt: T1,
      model: "opus",
    });
    const again = (extras: ScanArgs["extras"]) =>
      scan({ watchlist: [company("acme")], fetchText, db, now: at(T2), profile, extras });

    assert.deepEqual((await again([])).research, { queued: 0 });
    const onCall = { key: "on_call", heading: "On-call", description: "on-call work" };
    assert.deepEqual((await again([onCall])).research, { queued: 1 });
  });
});

describe("runScan: discovery", () => {
  const WR_URL = "https://workremotely.eu/api/jobs";
  /** A WorkRemotely.eu list body with one job open to the fixture country per name. */
  const wrPage = (...names: string[]) =>
    JSON.stringify({
      jobs: names.map((company) => ({ id: "x", company, eligible: [radarConfig.country.code] })),
    });

  /** Answers the WorkRemotely page with `page`, every other URL through `rest`; records URLs. */
  function withSource(page: string | Error, rest: FetchText) {
    const urls: string[] = [];
    const fetchText: FetchText = (url) => {
      urls.push(url);
      if (url !== WR_URL) return rest(url);
      return page instanceof Error ? Promise.reject(page) : Promise.resolve(page);
    };
    return { fetchText, urls };
  }

  /** A fake Claude: verification prompts get `verify[key]`, scoring prompts a valid score. */
  const claudeFor = (verify: Record<string, unknown>) =>
    fakeClaude((prompt) => {
      const key = /Recording: verify\/(\S+)$/.exec(prompt)?.[1];
      return key === undefined ? answer() : verify[key];
    });

  const onAshby = (slug: string) => ({
    kind: "product",
    summary: "Builds its own product.",
    hiresInCountry: "yes",
    ats: "ashby",
    atsSlug: slug,
    careersUrl: null,
    reason: "Own product.",
  });

  const sourceOn = { sources: ["workremotely" as const], limit: 5 };

  test("a newly watched company's offers are read and stored in the same scan", async () => {
    const { fetchText, urls } = withSource(
      wrPage("Acme Labs"),
      boards({ n8n: [job("n1")], acme: [job("a1"), job("a2")] }),
    );

    const result = await scan({
      watchlist: [company("n8n")],
      fetchText,
      db,
      now: at(T1),
      runClaude: claudeFor({ acmelabs: onAshby("acme") }).run,
      discoveryConfig: sourceOn,
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.discovery.outcomes.watched, [
      { name: "Acme Labs", ats: "ashby", slug: "acme" },
    ]);
    assert.deepEqual(
      result.companies.map((item) => item.name),
      ["n8n", "Acme Labs"],
    );
    assert.equal(read(result, "acme").new.length, 2);
    assert.equal(offerCount(), 3);
    assert.ok(urls.indexOf(WR_URL) < urls.findIndex((url) => url.includes("/n8n")));
    assert.equal(urls.filter((url) => url.includes("/acme")).length, 2, "board check and scan");
  });

  test("a company watched on an earlier scan is read on the next one", async () => {
    const rest = boards({ acme: [job("a1")] });
    await scan({
      watchlist: [],
      fetchText: withSource(wrPage("Acme Labs"), rest).fetchText,
      db,
      now: at(T1),
      runClaude: claudeFor({ acmelabs: onAshby("acme") }).run,
      discoveryConfig: sourceOn,
    });

    const claude = claudeFor({});
    const result = await scan({
      watchlist: [],
      fetchText: rest,
      db,
      now: at(T2),
      runClaude: claude.run,
    });

    assert.deepEqual(
      result.companies.map((item) => [item.name, item.status]),
      [["Acme Labs", "read"]],
    );
    assert.equal(read(result, "acme").open, 1);
    assert.equal(claude.calls.length, 0);
  });

  test("a discovered board equal to a watchlist entry is read once, under the watchlist name", async () => {
    const { fetchText, urls } = withSource(
      wrPage("Acme Labs"),
      boards({ ACME: [job("a1")], acme: [job("a1")] }),
    );

    const result = await scan({
      watchlist: [company("ACME", "Acme Watch")],
      fetchText,
      db,
      now: at(T1),
      runClaude: claudeFor({ acmelabs: onAshby("acme") }).run,
      discoveryConfig: sourceOn,
    });

    assert.deepEqual(
      result.companies.map((item) => [item.name, item.slug]),
      [["Acme Watch", "ACME"]],
    );
    assert.deepEqual(result.discovery.outcomes.watched, [
      { name: "Acme Labs", ats: "ashby", slug: "acme" },
    ]);
    assert.equal(urls.filter((url) => url.endsWith("/acme?includeCompensation=true")).length, 1);
    assert.equal(urls.filter((url) => url.endsWith("/ACME?includeCompensation=true")).length, 1);
  });

  test("a failing source raises the exit code to 2 and the boards are still read", async () => {
    const { fetchText } = withSource(
      new FetchError("HTTP 503", { status: 503 }),
      boards({ n8n: [job("n1")] }),
    );

    const result = await scan({
      watchlist: [company("n8n")],
      fetchText,
      db,
      now: at(T1),
      discoveryConfig: sourceOn,
    });

    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.discovery.failures, [
      { kind: "source", name: "WorkRemotely.eu", reason: "HTTP 503" },
    ]);
    assert.equal(read(result, "n8n").open, 1);
  });

  test("a failed verification raises the exit code to 2", async () => {
    const { fetchText } = withSource(wrPage("Acme Labs"), boards({}));

    const result = await scan({
      watchlist: [],
      fetchText,
      db,
      now: at(T1),
      runClaude: claudeFor({ acmelabs: { kind: "agency" } }).run,
      discoveryConfig: sourceOn,
    });

    assert.equal(result.exitCode, 2);
    assert.equal(result.discovery.failures[0]?.kind, "verification");
  });
});
