import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  formatResearchSummary,
  formatSummary,
  parseCommand,
  parsePort,
  runCli,
} from "../src/cli.ts";
import { ClaudeError, type RunClaude } from "../src/claude.ts";
import { enqueueResearch, openDb, researchQueue, upsertCompany } from "../src/db.ts";
import type { FetchText } from "../src/fetch.ts";
import type { FilterConfig } from "../src/filter.ts";
import { ECB_RATES_URL } from "../src/fx.ts";
import { FIXED_SECTIONS } from "../src/sections.ts";

const ecbXml = fs.readFileSync(
  path.join(import.meta.dirname, "fixtures", "ecb", "eurofxref-daily.xml"),
  "utf8",
);

/** The body of an empty board: Lever answers a bare array, every other ATS an object. */
function emptyBoardBody(url: string): string {
  if (url === ECB_RATES_URL) return ecbXml;
  const page = SOURCE_PAGES[url];
  if (page !== undefined) return page;
  return new URL(url).hostname.includes("lever") ? "[]" : JSON.stringify({ jobs: [] });
}

const fixtureFilter = path.join(import.meta.dirname, "fixtures", "filter.json");
const fixtureScore = path.join(import.meta.dirname, "fixtures", "score.json");
const fixtureProfile = path.join(import.meta.dirname, "fixtures", "profile.md");
const fixtureRadar = path.join(import.meta.dirname, "fixtures", "radar.json");
const fixtureResearch = path.join(import.meta.dirname, "fixtures", "research.json");

const RATING = (rating: number) => ({ rating, reason: "Fits." });

/** A valid verification answer that sends a company to check manually. */
const UNCLEAR = {
  kind: "unclear",
  summary: "Could not tell.",
  hiresInCountry: "unknown",
  ats: "unknown",
  atsSlug: null,
  careersUrl: null,
  reason: "No clear sources.",
};

/** Every recorded source page, keyed by its URL, for in-process fixture runs. */
const SOURCE_PAGES: Record<string, string> = Object.fromEntries(
  [
    ["https://workremotely.eu/api/jobs", "workremotely/jobs.json"],
    [
      "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
      "europeanremote/readme.md",
    ],
    ["https://justjoin.it/job-offers/remote", "justjoinit/remote.html"],
  ].map(([url = "", file = ""]) => [
    url,
    fs.readFileSync(path.join(import.meta.dirname, "fixtures", "sources", file), "utf8"),
  ]),
);

/** Writes a `discovery.json` with no source and limit 0 into the configuration directory. */
function writeNoDiscovery(): void {
  fs.writeFileSync(path.join(config, "discovery.json"), JSON.stringify({ sources: [], limit: 0 }));
}

/**
 * Fills `config/` and a second directory, which it returns, with a configuration that differs
 * from the fixture one in every file: another country, a filter no title passes, invalid score,
 * research and discovery files and an empty profile. A fixture run must ignore both.
 */
function writeOtherConfig(): string {
  const filter = readFixtureFilter();
  filter.title.keywords = ["nothing"];
  const elsewhere = path.join(dir, "elsewhere");
  fs.mkdirSync(elsewhere);
  for (const target of [config, elsewhere]) {
    fs.writeFileSync(
      path.join(target, "radar.json"),
      JSON.stringify({
        country: { code: "DE", name: "Germany" },
        currency: "SEK",
        salary: { minPerYear: 1, targetPerYear: 2 },
      }),
    );
    fs.writeFileSync(path.join(target, "filter.json"), JSON.stringify(filter));
    fs.writeFileSync(path.join(target, "score.json"), "{ not json");
    fs.writeFileSync(path.join(target, "research.json"), "{ not json");
    fs.writeFileSync(path.join(target, "discovery.json"), '{ "sources": ["nextleveljobs"] }');
    fs.writeFileSync(path.join(target, "watchlist.json"), "[]");
    fs.writeFileSync(path.join(target, "profile.md"), "");
  }
  return elsewhere;
}

/** A `runClaude` for in-process runs: never spawns `claude`, records each prompt, answers a valid score. */
function fakeClaude() {
  const prompts: string[] = [];
  const run: RunClaude = (prompt, { parse }) => {
    prompts.push(prompt);
    if (/^Recording: verify\//m.test(prompt)) return Promise.resolve(parse(UNCLEAR));
    return Promise.resolve(
      parse({
        ratings: {
          stack: RATING(4),
          salary: RATING(3),
          stability: RATING(4),
          remote_culture: RATING(5),
        },
        disqualifiers: [],
      }),
    );
  };
  return { run, prompts };
}

const readFixtureFilter = (): FilterConfig =>
  JSON.parse(fs.readFileSync(fixtureFilter, "utf8")) as FilterConfig;

const cliPath = path.join(import.meta.dirname, "..", "src", "cli.ts");

let dir: string;
/**
 * `config/` in `dir`, the default configuration directory; it starts with only `radar.json` and
 * `research.json`.
 */
let config: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
  config = path.join(dir, "config");
  fs.mkdirSync(config);
  fs.copyFileSync(fixtureRadar, path.join(config, "radar.json"));
  fs.copyFileSync(fixtureResearch, path.join(config, "research.json"));
});

afterEach(() => {
  fs.chmodSync(dir, 0o700);
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs the real CLI in a child process with `cwd`, never inheriting `JOB_SNIFFER_DATA_DIR` or
 * `JOB_SNIFFER_CONFIG_DIR`; `extraEnv` is added on top.
 */
function runProcess(
  args: string[],
  cwd: string,
  dataDir?: string,
  extraEnv: Record<string, string> = {},
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.JOB_SNIFFER_DATA_DIR;
  delete env.JOB_SNIFFER_CONFIG_DIR;
  if (dataDir !== undefined) env.JOB_SNIFFER_DATA_DIR = dataDir;
  Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const rejectAll: FetchText = (url) => Promise.reject(new Error(`unexpected request ${url}`));

/** Runs the CLI in process with `answer` as `fetchText`, recording every URL it is asked for. */
async function runRecorded(
  args: string[],
  env: Record<string, string | undefined> = {},
  answer: FetchText = rejectAll,
  claude = fakeClaude(),
) {
  const requests: string[] = [];
  const fetchText: FetchText = (url) => {
    requests.push(url);
    return answer(url);
  };
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    cwd: dir,
    env,
    fetchText,
    runClaude: claude.run,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr, requests, prompts: claude.prompts };
}

const NO_SCORING = { scored: 0, waiting: 0, disqualified: 0, failures: [], profileMissing: false };
const SCORING_LINE = "Scoring: 0 scored, 0 waiting for the next scan, 0 failed.";
const NO_RESEARCH = { queued: 0 };
const RESEARCH_LINE = "Research queue: 0 companies waiting.";
const NO_DISCOVERY = {
  sources: 0,
  listed: 0,
  new: 0,
  verified: 0,
  waiting: 0,
  outcomes: { watched: [], manual: [], blocked: [], notEligible: [] },
  failures: [],
};
const DISCOVERY_LINE =
  "Discovery: 0 companies listed on 0 sources, 0 new, 0 verified, 0 waiting for the next scan, 0 failed.";

const isRoot = process.getuid?.() === 0;

describe("parseCommand", () => {
  test("returns a known command", () => {
    assert.equal(parseCommand(["scan", "--fixtures"]), "scan");
  });

  test("returns undefined for an unknown command", () => {
    assert.equal(parseCommand(["deploy"]), undefined);
  });
});

describe("cli: commands", () => {
  test("an unknown command prints the usage and exits 1", async () => {
    const { code, stderr } = await runRecorded(["deploy"]);
    assert.equal(code, 1);
    assert.match(stderr, /Usage: node src\/cli\.ts <scan\|research\|dashboard\|config-check>/);
  });

  test("an unknown scan option prints the usage and exits 1 before any request", async () => {
    const { code, stderr, requests } = await runRecorded(["scan", "--live"]);
    assert.equal(code, 1);
    assert.match(stderr, /Usage: node src\/cli\.ts scan \[--fixtures\]/);
    assert.deepEqual(requests, []);
  });
});

describe("cli: research", () => {
  /** `score.json` and `profile.md` from the fixtures in `config/`; returns the env. */
  function liveSetup(profile?: string) {
    fs.copyFileSync(fixtureScore, path.join(config, "score.json"));
    if (profile === undefined) fs.copyFileSync(fixtureProfile, path.join(config, "profile.md"));
    else fs.writeFileSync(path.join(config, "profile.md"), profile);
    return { JOB_SNIFFER_DATA_DIR: path.join(dir, "data") };
  }

  test("an unknown option prints the usage and exits 1 before any call", async () => {
    const { code, stderr, prompts } = await runRecorded(["research", "--live"], liveSetup());
    assert.equal(code, 1);
    assert.match(
      stderr,
      /Usage: node src\/cli\.ts research \[--limit N\] \[--new-only\] \[--fixtures\]/,
    );
    assert.deepEqual(prompts, []);
  });

  for (const limit of [["21"], ["-1"], ["x"], ["1.5"], []]) {
    test(`--limit ${limit.join("") || "without a value"} exits 1 before any call`, async () => {
      const { code, stderr, prompts } = await runRecorded(
        ["research", "--limit", ...limit],
        liveSetup(),
      );
      assert.equal(code, 1);
      assert.match(stderr, /--limit must be a whole number from 0 to 20/);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(path.join(dir, "data")), false);
    });
  }

  test("an invalid score.json exits 1 naming the file, before any call or database", async () => {
    const env = liveSetup();
    fs.writeFileSync(path.join(config, "score.json"), "{ not json");
    const { code, stderr, prompts } = await runRecorded(["research"], env);

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "score.json")), stderr);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test("a research.json with the fixed key layoffs exits 1 naming the file, before any call or database", async () => {
    const env = liveSetup();
    fs.writeFileSync(
      path.join(config, "research.json"),
      JSON.stringify([{ key: "layoffs", heading: "Layoffs", description: "layoffs" }]),
    );
    const { code, stderr, prompts } = await runRecorded(["research"], env);

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "research.json")), stderr);
    assert.match(stderr, /layoffs is a fixed section/);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  for (const [name, profile] of [
    ["a missing", null],
    ["a blank", " \n"],
  ] as const) {
    test(`${name} profile.md exits 1 naming it, before any call or database`, async () => {
      const env = liveSetup(profile ?? "");
      if (profile === null) fs.rmSync(path.join(config, "profile.md"));
      const { code, stderr, prompts } = await runRecorded(["research"], env);

      assert.equal(code, 1);
      assert.match(stderr, /profile\.md/);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(path.join(dir, "data")), false);
    });
  }

  test("a jobs.db that cannot be opened exits 1 before any call", async () => {
    const env = liveSetup();
    fs.mkdirSync(path.join(env.JOB_SNIFFER_DATA_DIR, "jobs.db"), { recursive: true });
    const { code, stderr, prompts } = await runRecorded(["research"], env);

    assert.equal(code, 1);
    assert.ok(stderr.includes(env.JOB_SNIFFER_DATA_DIR), stderr);
    assert.deepEqual(prompts, []);
  });

  test("an empty queue prints the zero summary and exits 0", async () => {
    const { code, stdout, stderr, prompts } = await runRecorded(
      ["research", "--limit", "20"],
      liveSetup(),
    );

    assert.equal(code, 0, stderr);
    assert.equal(stdout, "Research: 0 researched, 0 pros and cons updated, 0 waiting, 0 failed.\n");
    assert.deepEqual(prompts, []);
  });

  test("--new-only is accepted: an empty queue prints the zero summary and exits 0", async () => {
    const { code, stdout, stderr, prompts } = await runRecorded(
      ["research", "--new-only", "--limit", "20"],
      liveSetup(),
    );

    assert.equal(code, 0, stderr);
    assert.equal(stdout, "Research: 0 researched, 0 pros and cons updated, 0 waiting, 0 failed.\n");
    assert.deepEqual(prompts, []);
  });

  /** Queues each slug as a user request, in the given order; returns the data directory. */
  function queueRequested(slugs: string[]): string {
    const env = liveSetup();
    const db = openDb(env.JOB_SNIFFER_DATA_DIR);
    slugs.forEach((slug, index) => {
      const at = new Date(Date.parse("2026-12-03T10:00:00.000Z") + index * 1000).toISOString();
      const companyId = upsertCompany(db, { name: slug, ats: "ashby", slug }, at);
      enqueueResearch(db, companyId, "requested", at);
    });
    db.close();
    return env.JOB_SNIFFER_DATA_DIR;
  }

  /** A `runClaude` that answers valid findings to a call with tools and pros and cons otherwise. */
  function fakeResearchClaude() {
    const prompts: string[] = [];
    const run: RunClaude = (prompt, { tools, parse }) => {
      prompts.push(prompt);
      const sections = Object.fromEntries(
        [...FIXED_SECTIONS, { key: "engineering_practices" }].map(({ key }) => [key, []]),
      );
      return Promise.resolve(
        parse(
          tools.length > 0
            ? { summary: "A company.", website: null, sections }
            : { pros: ["Remote."], cons: ["Small."] },
        ),
      );
    };
    return { run, prompts };
  }

  test("without --limit researches five companies and leaves the rest waiting, exit 0", async () => {
    const slugs = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const dataDir = queueRequested(slugs);
    const claude = fakeResearchClaude();
    const { code, stdout, stderr } = await runRecorded(
      ["research"],
      { JOB_SNIFFER_DATA_DIR: dataDir },
      rejectAll,
      claude,
    );

    assert.equal(code, 0, stderr);
    assert.equal(claude.prompts.length, 10);
    assert.match(
      stdout,
      /^Research: 5 researched, 0 pros and cons updated, 2 waiting, 0 failed\.$/m,
    );
    const db = openDb(dataDir);
    assert.deepEqual(
      researchQueue(db).map((entry) => entry.name),
      ["a6", "a7"],
    );
    db.close();
  });

  test("a dossier file that cannot be written exits 1, keeping the companies before it", async () => {
    const dataDir = queueRequested(["first", "second"]);
    fs.mkdirSync(path.join(dataDir, "companies", "ashby-second.md"), { recursive: true });
    const claude = fakeResearchClaude();
    const { code, stderr } = await runRecorded(
      ["research"],
      { JOB_SNIFFER_DATA_DIR: dataDir },
      rejectAll,
      claude,
    );

    assert.equal(code, 1);
    assert.match(stderr, /^Research failed: .*ashby-second\.md/m);
    assert.equal(claude.prompts.length, 4);
    assert.match(
      fs.readFileSync(path.join(dataDir, "companies", "ashby-first.md"), "utf8"),
      /^# first$/m,
    );
    const db = openDb(dataDir);
    const files = db
      .prepare("SELECT d.file FROM dossiers d JOIN companies c ON c.id = d.company_id")
      .all()
      .map((row) => row.file);
    assert.deepEqual(files, ["ashby-first.md"]);
    assert.deepEqual(
      researchQueue(db).map((entry) => entry.name),
      ["second"],
    );
    db.close();
  });

  test("a failing company is named under Failed: with control characters stripped, exit 2", async () => {
    const env = liveSetup();
    const db = openDb(env.JOB_SNIFFER_DATA_DIR);
    const companyId = upsertCompany(
      db,
      { name: "Acme\u001b[31m", ats: "ashby", slug: "acme" },
      "2026-12-03T10:00:00.000Z",
    );
    enqueueResearch(db, companyId, "requested", "2026-12-03T10:00:00.000Z");
    db.close();
    const prompts: string[] = [];
    const failing: RunClaude = (prompt) => {
      prompts.push(prompt);
      return Promise.reject(new ClaudeError("claude -p timed out\u0007 after 600000 ms"));
    };
    const { code, stdout } = await runRecorded(["research"], env, rejectAll, {
      run: failing,
      prompts,
    });

    assert.equal(code, 2);
    assert.equal(prompts.length, 1);
    assert.match(
      stdout,
      /^Research: 0 researched, 0 pros and cons updated, 0 waiting, 1 failed\.$/m,
    );
    assert.match(stdout, /^Failed:\n {2}Acme \[31m: claude -p timed out {2}after 600000 ms$/m);
  });
});

describe("cli: research --fixtures", () => {
  test("after scan --fixtures writes the dossier, names the invalid and the missing recording, exits 2", () => {
    const dataDir = path.join(dir, "data-dir");
    const scan = runProcess(["scan", "--fixtures"], dir, dataDir);
    assert.equal(scan.status, 2, scan.stderr);
    assert.match(
      scan.stdout,
      /^Research queue: 2 companies waiting\. Run npm run research to research them\.$/m,
    );
    // Only Resend and GitLab qualify after the fixture scan; n8n is queued as a user request
    // (which no scan removes) to cover a company with no recording.
    const db = openDb(dataDir);
    const n8n = Number(db.prepare("SELECT id FROM companies WHERE ats_slug = 'n8n'").get()?.id);
    enqueueResearch(db, n8n, "requested", "2026-12-03T10:00:00.000Z");
    db.close();
    const elsewhere = writeOtherConfig();

    const { status, stdout, stderr } = runProcess(["research", "--fixtures"], dir, dataDir, {
      JOB_SNIFFER_CONFIG_DIR: elsewhere,
    });

    assert.equal(status, 2, stderr);
    assert.match(
      stdout,
      /^Research: 1 researched, 0 pros and cons updated, 0 waiting, 2 failed\.$/m,
    );
    const file = path.join(dataDir, "companies", "ashby-resend.md");
    assert.ok(stdout.includes(`\n  Resend: ${file}\n`), stdout);
    const dossier = fs.readFileSync(file, "utf8");
    assert.match(dossier, /^# Resend$/m);
    assert.match(dossier, /^## Pros and cons for you$/m);
    const headings = dossier.split("\n").filter((line) => line.startsWith("## "));
    assert.deepEqual(headings.slice(6, 9), [
      "## Hiring from Spain",
      "## Engineering practices",
      "## Downsides",
    ]);
    assert.match(dossier, /^- Public repositories show changes landing through pull requests/m);
    assert.match(dossier, /^1\. <https:\/\/resend\.com\/docs\/introduction>$/m);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "companies")), ["ashby-resend.md"]);
    assert.match(
      stdout,
      /^ {2}GitLab: Answer does not match the schema: "sections\.funding_revenue\[0\]\.sources" must be a list of 1 to 3 items$/m,
    );
    assert.match(stdout, /^ {2}n8n: No recording for research\/ashby-n8n$/m);
    assert.match(stderr, /^Researching \[n8n\] \(1\/3\)\.\.\.$/m);
  });
});

describe("formatResearchSummary", () => {
  test("lists the counts, each dossier with its path and each failure", () => {
    assert.equal(
      formatResearchSummary({
        researched: 1,
        prosConsOnly: 1,
        waiting: 2,
        failures: [{ company: "Broken", reason: "No recording for research/ashby-broken" }],
        dossiers: [
          { company: "n8n", file: "/data/companies/ashby-n8n.md" },
          { company: "Resend", file: "/data/companies/ashby-resend.md" },
        ],
      }),
      [
        "Research: 1 researched, 1 pros and cons updated, 2 waiting, 1 failed.",
        "",
        "Dossiers:",
        "  n8n: /data/companies/ashby-n8n.md",
        "  Resend: /data/companies/ashby-resend.md",
        "",
        "Failed:",
        "  Broken: No recording for research/ashby-broken",
        "",
      ].join("\n"),
    );
  });
});

describe("cli: scan --fixtures", () => {
  test("first run lists companies and new offers, reports the failures, exits 2", () => {
    const dataDir = path.join(dir, "data-dir");
    const { status, stdout, stderr } = runProcess(["scan", "--fixtures"], dir, dataDir);

    assert.equal(status, 2, stderr);
    assert.match(stdout, /^Scan finished: 12 companies, 7 read, 5 failed\.$/m);
    assert.match(stdout, /^n8n +2 open +0 pass +\+0 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^Resend +2 open +1 pass +\+1 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^ClickHouse +5 open +2 pass +\+1 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^Scoring: 3 scored, 0 waiting for the next scan, 1 failed\.$/m);
    assert.deepEqual(
      stdout.match(/^ {2}Scoring .*$/gm),
      [
        '  Scoring [ClickHouse] Senior Fullstack Engineer: Answer does not match the schema: "ratings.stack": rating must be a whole number from 1 to 5',
      ],
      "the deliberately invalid recording is the only scoring failure",
    );
    assert.match(
      stdout,
      /^ {2}Scoring \[ClickHouse\] Senior Fullstack Engineer: Answer does not match the schema: "ratings\.stack"/m,
    );
    assert.match(stdout, /^Disqualified by scoring: 1 new or reappeared offer\.$/m);
    assert.doesNotMatch(stdout, /Forward Deployed/);
    assert.match(stderr, /Scoring failed for \[ClickHouse\] Senior Fullstack Engineer/);
    assert.match(stdout, /^GitLab +3 open +1 pass +\+1 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^Spotify +3 open +0 pass +\+0 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^Hugging Face +3 open +0 pass +\+0 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^ {2}Broken Shape \(ashby\): Unexpected response shape: /m);
    assert.match(stdout, /^ {2}Broken Greenhouse \(greenhouse\): Unexpected response shape: /m);
    assert.match(stdout, /^ {2}Broken Lever \(lever\): Unexpected response shape: /m);
    assert.match(stdout, /^ {2}Broken Workable \(workable\): Unexpected response shape: /m);
    assert.match(stdout, /^ {2}Missing \(ashby\): HTTP 404$/m);
    assert.match(
      stdout,
      /^ {2}\[GitLab\] Intermediate Backend Engineer, Pipeline Authoring {2}score 76 {2}https:\/\/job-boards\.greenhouse\.io\/gitlab\/jobs\/8773028002$/m,
    );
    assert.doesNotMatch(stdout, /\[n8n\] Staff/);
    assert.match(
      stdout,
      /^ {2}\[Resend\] Backend Engineer {2}score 79 {2}https:\/\/jobs\.ashbyhq\.com\/resend\//m,
    );
    assert.doesNotMatch(stdout, /Platform Engineer {2}https:\/\/jobs\.ashbyhq\.com\/resend\/a9fc/);
    assert.ok(fs.existsSync(path.join(dataDir, "jobs.db")));
  });

  test("lists passing offers, prints the rejected count and ignores config/ and JOB_SNIFFER_CONFIG_DIR", () => {
    const expected = runProcess(["scan", "--fixtures"], dir, path.join(dir, "data-a"));
    assert.equal(expected.status, 2, expected.stderr);
    assert.match(expected.stdout, /^New:$/m);
    assert.match(expected.stdout, /^ {2}\[Resend\] Backend Engineer {2}score 79 {2}https:/m);
    assert.match(expected.stdout, /^Rejected by the hard filter: \d+ new or reappeared offers\.$/m);

    const elsewhere = writeOtherConfig();
    const other = runProcess(["scan", "--fixtures"], dir, path.join(dir, "data-b"), {
      JOB_SNIFFER_CONFIG_DIR: elsewhere,
    });

    assert.equal(other.status, 2, other.stderr);
    assert.equal(other.stdout, expected.stdout);
  });

  test("discovers companies from the recorded sources: watched with offers, blocked, manual, not eligible and a failed verification", () => {
    const dataDir = path.join(dir, "data-dir");
    const { status, stdout, stderr } = runProcess(["scan", "--fixtures"], dir, dataDir);

    assert.equal(status, 2, stderr);
    assert.match(
      stdout,
      /^Discovery: 9 companies listed on 3 sources, 9 new, 8 verified, 0 waiting for the next scan, 1 failed\.$/m,
    );
    assert.match(stdout, /^Now watched:\n {2}Supabase \(ashby supabase\)$/m);
    assert.match(stdout, /^Supabase +3 open +\d+ pass +\+\d+ new +-0 gone +~0 back$/m);
    assert.match(stdout, /^Blocked as intermediaries:$/m);
    assert.match(stdout, /^ {2}Newxel {2}\S.*$/m);
    assert.match(stdout, /^Check manually:$/m);
    assert.match(stdout, /^ {2}XTB {2}\S.*$/m);
    assert.match(stdout, /^Not hiring in Spain:\n {2}Rublon$/m);
    assert.match(
      stdout,
      /^ {2}Quick verification of Horizon3: Answer does not match the schema: "kind"/m,
    );
    assert.match(stderr, /Quick verification of Horizon3 failed: /);
    assert.doesNotMatch(stdout, /GitLab \(/, "GitLab is on the watchlist, not discovered");
  });

  test("a second run sends no verification for verified companies and lists no new outcome", () => {
    const dataDir = path.join(dir, "data-dir");
    runProcess(["scan", "--fixtures"], dir, dataDir);
    const { status, stdout, stderr } = runProcess(["scan", "--fixtures"], dir, dataDir);

    assert.equal(status, 2, stderr);
    assert.match(
      stdout,
      /^Discovery: 9 companies listed on 3 sources, 0 new, 0 verified, 0 waiting for the next scan, 1 failed\.$/m,
    );
    assert.doesNotMatch(
      stdout,
      /^(Now watched|Check manually|Blocked as intermediaries|Not hiring in Spain):$/m,
    );
    assert.match(stdout, /^Supabase +3 open/m);
  });

  test("a second run on the same recordings reports no changes", () => {
    const dataDir = path.join(dir, "data-dir");
    runProcess(["scan", "--fixtures"], dir, dataDir);
    const { status, stdout, stderr } = runProcess(["scan", "--fixtures"], dir, dataDir);

    assert.equal(status, 2, stderr);
    assert.match(stdout, /^n8n +2 open +0 pass +\+0 new +-0 gone +~0 back$/m);
    assert.match(stdout, /^No new, gone or reappeared offers\.$/m);
    assert.doesNotMatch(stdout, /^Rejected by the hard filter/m);
    assert.doesNotMatch(stdout, /^New:$/m);
  });

  test("without JOB_SNIFFER_DATA_DIR it writes under data/fixtures/ and leaves live data untouched", () => {
    const liveDb = path.join(dir, "data", "jobs.db");
    const live = openDb(path.join(dir, "data"));
    live
      .prepare(
        "INSERT INTO companies (name, ats, ats_slug, created_at) VALUES ('Acme', 'ashby', 'acme', ?)",
      )
      .run("2026-12-03T10:00:00.000Z");
    live.close();
    const bytesBefore = fs.readFileSync(liveDb);
    const mtimeBefore = fs.statSync(liveDb).mtimeMs;

    const { status, stderr } = runProcess(["scan", "--fixtures"], dir);

    assert.equal(status, 2, stderr);
    assert.ok(fs.existsSync(path.join(dir, "data", "fixtures", "jobs.db")));
    assert.deepEqual(fs.readFileSync(liveDb), bytesBefore);
    assert.equal(fs.statSync(liveDb).mtimeMs, mtimeBefore);
  });

  test("an empty JOB_SNIFFER_DATA_DIR counts as unset", async () => {
    const emptyBoard: FetchText = (url) => Promise.resolve(emptyBoardBody(url));
    const { code, stderr } = await runRecorded(
      ["scan", "--fixtures"],
      { JOB_SNIFFER_DATA_DIR: "" },
      emptyBoard,
    );

    assert.equal(code, 0, stderr);
    assert.ok(fs.existsSync(path.join(dir, "data", "fixtures", "jobs.db")));
    assert.equal(fs.existsSync(path.join(dir, "jobs.db")), false);
  });
});

describe("cli: live scan with an injected fetchText", () => {
  test("two clean runs exit 0, the second reporting no changes", async () => {
    writeNoDiscovery();
    fs.copyFileSync(fixtureFilter, path.join(config, "filter.json"));
    fs.copyFileSync(fixtureScore, path.join(config, "score.json"));
    fs.copyFileSync(fixtureProfile, path.join(config, "profile.md"));
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([
        { name: "Acme", ats: "ashby", slug: "acme" },
        { name: "Globex", ats: "ashby", slug: "globex" },
      ]),
    );
    const env = { JOB_SNIFFER_DATA_DIR: path.join(dir, "live-data") };
    const boards: FetchText = (url) => {
      if (url === ECB_RATES_URL) return Promise.resolve(ecbXml);
      const slug = /job-board\/([^?]+)/.exec(url)?.[1] ?? "";
      const jobs = [
        {
          id: `${slug}-1`,
          title: "Backend Engineer",
          isListed: true,
          jobUrl: `https://jobs.ashbyhq.com/${slug}/1`,
        },
      ];
      return Promise.resolve(JSON.stringify({ jobs }));
    };

    const first = await runRecorded(["scan"], env, boards);
    const second = await runRecorded(["scan"], env, boards);

    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^Scan finished: 2 companies, 2 read, 0 failed\.$/m);
    assert.match(
      first.stdout,
      /^ {2}\[Acme\] Backend Engineer {2}score 79 {2}https:\/\/jobs\.ashbyhq\.com\/acme\/1$/m,
    );
    assert.match(first.stdout, /^Scoring: 2 scored, 0 waiting for the next scan, 0 failed\.$/m);
    assert.match(
      first.stdout,
      /^Research queue: 2 companies waiting\. Run npm run research to research them\.$/m,
    );
    assert.equal(first.requests.length, 3, "the rates and two boards");
    assert.equal(first.prompts.length, 2);
    assert.equal(second.prompts.length, 0, "unchanged offers are not scored again");
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^No new, gone or reappeared offers\.$/m);
    assert.doesNotMatch(second.stdout, /^New:$/m);
  });
});

describe("cli: scan that cannot run", () => {
  for (const [label, content, problem] of [
    ["an unknown source", { sources: ["nextleveljobs"], limit: 1 }, /"nextleveljobs"/],
    ["a negative limit", { sources: [], limit: -1 }, /"limit" must be a whole number from 0/],
    ["a missing file", null, /cannot read the file/],
  ] as const) {
    test(`a discovery.json with ${label} exits 1 naming the file, before any request or database`, async () => {
      fs.writeFileSync(
        path.join(config, "watchlist.json"),
        JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
      );
      fs.copyFileSync(fixtureFilter, path.join(config, "filter.json"));
      fs.copyFileSync(fixtureScore, path.join(config, "score.json"));
      if (content !== null) {
        fs.writeFileSync(path.join(config, "discovery.json"), JSON.stringify(content));
      }

      const { code, stderr, requests, prompts } = await runRecorded(["scan"], {
        JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
      });

      assert.equal(code, 1);
      assert.ok(stderr.includes(path.join(config, "discovery.json")), stderr);
      assert.match(stderr, problem);
      assert.deepEqual(requests, []);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(path.join(dir, "data")), false);
    });
  }

  test("an invalid score.json exits 1 naming the file, before any request or database", async () => {
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
    );
    fs.copyFileSync(fixtureFilter, path.join(config, "filter.json"));
    const score = JSON.parse(fs.readFileSync(fixtureScore, "utf8")) as {
      criteria: { weight: number }[];
    };
    score.criteria[0] = { ...score.criteria[0], weight: (score.criteria[0]?.weight ?? 0) - 10 };
    fs.writeFileSync(path.join(config, "score.json"), JSON.stringify(score));
    const { code, stderr, requests, prompts } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "score.json")), stderr);
    assert.match(stderr, /must sum to 100/);
    assert.deepEqual(requests, []);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test("a missing profile.md still scans, names profile.md and exits 2", async () => {
    writeNoDiscovery();
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
    );
    fs.copyFileSync(fixtureFilter, path.join(config, "filter.json"));
    fs.copyFileSync(fixtureScore, path.join(config, "score.json"));
    const board: FetchText = (url) =>
      Promise.resolve(
        url === ECB_RATES_URL
          ? ecbXml
          : JSON.stringify({
              jobs: [
                {
                  id: "1",
                  title: "Backend Engineer",
                  isListed: true,
                  jobUrl: "https://jobs.ashbyhq.com/acme/1",
                },
              ],
            }),
      );
    const { code, stdout, prompts } = await runRecorded(
      ["scan"],
      { JOB_SNIFFER_DATA_DIR: path.join(dir, "data") },
      board,
    );

    assert.equal(code, 2);
    assert.deepEqual(prompts, []);
    assert.match(stdout, /^ {2}profile\.md: missing or empty$/m);
    assert.match(stdout, /^Scoring: 0 scored, 1 waiting for the next scan, 0 failed\.$/m);
    assert.match(stdout, /^ {2}\[Acme\] Backend Engineer {2}https:/m);
  });

  test("an invalid watchlist exits 1 naming the entry, before any request", async () => {
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby" }]),
    );
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.match(stderr, /entry 0: "slug" must be a non-empty string/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test("a watchlist that is not JSON exits 1 before any request", async () => {
    fs.writeFileSync(path.join(config, "watchlist.json"), "[{ name: n8n");
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.match(stderr, /not valid JSON/);
    assert.deepEqual(requests, []);
  });

  test("a missing filter.json exits 1 naming the file, before any request or database", async () => {
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
    );
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "filter.json")), stderr);
    assert.match(stderr, /cannot read the file/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test("a missing watchlist.json exits 1 naming the file, before any request or database", async () => {
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "watchlist.json")), stderr);
    assert.match(stderr, /cannot read the file/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test("a filter.json that still has salary exits 1 naming the file and the key, before any request or database", async () => {
    fs.writeFileSync(
      path.join(config, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
    );
    const filter: Record<string, unknown> = {
      ...readFixtureFilter(),
      salary: { minEurPerYear: 70000 },
    };
    const file = path.join(config, "filter.json");
    fs.writeFileSync(file, JSON.stringify(filter));
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(file), stderr);
    assert.match(stderr, /"salary" is not a known key/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(path.join(dir, "data")), false);
  });

  test(
    "an unwritable data directory exits 1 naming the path, before any request",
    { skip: isRoot && "root ignores directory permissions" },
    async () => {
      fs.chmodSync(dir, 0o500);
      const dataDir = path.join(dir, "data");
      const { code, stderr, requests } = await runRecorded(["scan", "--fixtures"], {
        JOB_SNIFFER_DATA_DIR: dataDir,
      });

      assert.equal(code, 1);
      assert.ok(stderr.includes(dataDir), stderr);
      assert.match(stderr, /cannot be created or written/);
      assert.deepEqual(requests, []);
    },
  );

  test("a jobs.db that cannot be opened exits 1 naming its path, before any request", async () => {
    const dataDir = path.join(dir, "data");
    const dbPath = path.join(dataDir, "jobs.db");
    fs.mkdirSync(dbPath, { recursive: true });

    const { code, stderr, requests } = await runRecorded(["scan", "--fixtures"], {
      JOB_SNIFFER_DATA_DIR: dataDir,
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(`Database ${dbPath} cannot be opened: `), stderr);
    assert.deepEqual(requests, []);
  });
});

describe("formatSummary: discovery", () => {
  const discovery = {
    sources: 3,
    listed: 14,
    new: 5,
    verified: 3,
    waiting: 1,
    outcomes: {
      watched: [{ name: "Acme", ats: "ashby" as const, slug: "acme" }],
      manual: [
        {
          name: "Foo",
          careersUrl: "https://foo.example/careers",
          reason: "Careers page on Personio.",
        },
        { name: "Quux", careersUrl: null, reason: "No careers page found." },
      ],
      blocked: [{ name: "Bar", reason: "Staffing agency placing contractors with clients." }],
      notEligible: [{ name: "Baz" }],
    },
    failures: [
      { kind: "source" as const, name: "WorkRemotely.eu", reason: "HTTP 503" },
      { kind: "verification" as const, name: "Qux", reason: "Answer is not valid JSON" },
    ],
  };
  const summary = (value: typeof discovery) =>
    formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: value,
        rates: { status: "read", date: "2026-12-03" },
        companies: [],
      },
      "Spain",
    );

  test("prints the discovery line, each outcome list and the discovery failures", () => {
    assert.equal(
      summary(discovery),
      [
        "Scan finished: 0 companies, 0 read, 0 failed.",
        "",
        "Discovery: 14 companies listed on 3 sources, 5 new, 3 verified, 1 waiting for the next scan, 1 failed.",
        "",
        "Now watched:",
        "  Acme (ashby acme)",
        "",
        "Check manually:",
        "  Foo  https://foo.example/careers  Careers page on Personio.",
        "  Quux  No careers page found.",
        "",
        "Blocked as intermediaries:",
        "  Bar  Staffing agency placing contractors with clients.",
        "",
        "Not hiring in Spain:",
        "  Baz",
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Failed:",
        "  WorkRemotely.eu: HTTP 503",
        "  Quick verification of Qux: Answer is not valid JSON",
        "",
      ].join("\n"),
    );
  });

  test("leaves out empty lists and uses the singular for one", () => {
    const text = summary({
      ...discovery,
      sources: 1,
      listed: 1,
      outcomes: { ...NO_DISCOVERY.outcomes, notEligible: [{ name: "Baz" }] },
      failures: [],
    });

    assert.match(
      text,
      /^Discovery: 1 company listed on 1 source, 5 new, 3 verified, 1 waiting for the next scan, 0 failed\.$/m,
    );
    assert.doesNotMatch(text, /^(Now watched|Check manually|Blocked as intermediaries|Failed):$/m);
    assert.match(text, /^Not hiring in Spain:\n {2}Baz$/m);
  });

  test("replaces an ANSI escape in a discovered name and reason", () => {
    const text = summary({
      ...discovery,
      outcomes: {
        ...discovery.outcomes,
        blocked: [{ name: "Bar\u001b[31m", reason: "Agency\u009b." }],
      },
      failures: [{ kind: "verification", name: "Qux\u001b]0;x\u0007", reason: "bad\r" }],
    });

    assert.match(text, /^ {2}Bar \[31m {2}Agency \.$/m);
    assert.match(text, /^ {2}Quick verification of Qux \]0;x : bad $/m);
    const controls = Array.from(text).filter((char) => {
      const code = char.charCodeAt(0);
      return (code <= 0x1f && char !== "\n") || (code >= 0x7f && code <= 0x9f);
    });
    assert.deepEqual(controls, []);
  });
});

describe("formatSummary", () => {
  test("prints counts per read company, then failed, new, back and gone offers", () => {
    const text = formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "read", date: "2026-12-03" },
        companies: [
          {
            name: "n8n",
            ats: "ashby",
            slug: "n8n",
            status: "read",
            open: 86,
            pass: 40,
            rejected: 3,
            new: [{ title: "Staff Engineer", url: "https://jobs.example/n8n/1" }],
            gone: [],
            back: [{ title: "Designer", url: "https://jobs.example/n8n/2" }],
          },
          { name: "Acme", ats: "ashby", slug: "acme", status: "failed", reason: "HTTP 404" },
          {
            name: "Mapbox",
            ats: "ashby",
            slug: "mapbox",
            status: "read",
            open: 0,
            pass: 0,
            rejected: 0,
            new: [],
            gone: [{ title: "ML Engineer", url: "https://jobs.example/mapbox/3" }],
            back: [],
          },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 3 companies, 2 read, 1 failed.",
        "",
        "n8n     86 open   40 pass   +1 new   -0 gone   ~1 back",
        "Mapbox   0 open    0 pass   +0 new   -1 gone   ~0 back",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Failed:",
        "  Acme (ashby): HTTP 404",
        "",
        "New:",
        "  [n8n] Staff Engineer  https://jobs.example/n8n/1",
        "",
        "Back:",
        "  [n8n] Designer  https://jobs.example/n8n/2",
        "",
        "Gone:",
        "  [Mapbox] ML Engineer",
        "",
        "Rejected by the hard filter: 3 new or reappeared offers.",
        "",
      ].join("\n"),
    );
  });

  test("says so when nothing changed", () => {
    const text = formatSummary(
      {
        exitCode: 0,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "read", date: "2026-12-03" },
        companies: [
          {
            name: "n8n",
            ats: "ashby",
            slug: "n8n",
            status: "read",
            open: 2,
            pass: 0,
            rejected: 0,
            new: [],
            gone: [],
            back: [],
          },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 1 company, 1 read, 0 failed.",
        "",
        "n8n  2 open   0 pass   +0 new   -0 gone   ~0 back",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "No new, gone or reappeared offers.",
        "",
      ].join("\n"),
    );
  });

  test("does not say nothing changed when offers were rejected", () => {
    const text = formatSummary(
      {
        exitCode: 0,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "read", date: "2026-12-03" },
        companies: [
          {
            name: "n8n",
            ats: "ashby",
            slug: "n8n",
            status: "read",
            open: 2,
            pass: 0,
            rejected: 2,
            new: [],
            gone: [],
            back: [],
          },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 1 company, 1 read, 0 failed.",
        "",
        "n8n  2 open   0 pass   +0 new   -0 gone   ~0 back",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Rejected by the hard filter: 2 new or reappeared offers.",
        "",
      ].join("\n"),
    );
  });

  test("sums the rejected offers of all companies and names one offer in the singular", () => {
    const company = (name: string, rejected: number) => ({
      name,
      ats: "ashby" as const,
      slug: name,
      status: "read" as const,
      open: 1,
      pass: 0,
      rejected,
      new: [],
      gone: [],
      back: [],
    });
    const lines = (rejected: number[]) =>
      formatSummary(
        {
          exitCode: 0,
          scoring: NO_SCORING,
          research: NO_RESEARCH,
          discovery: NO_DISCOVERY,
          rates: { status: "read", date: "2026-12-03" },
          companies: rejected.map((count, index) => company(`c${String(index)}`, count)),
        },
        "Spain",
      );

    assert.match(lines([1, 2]), /^Rejected by the hard filter: 3 new or reappeared offers\.$/m);
    assert.match(lines([1, 0]), /^Rejected by the hard filter: 1 new or reappeared offer\.$/m);
  });

  test("prints the research queue line after the scoring line", () => {
    const summary = (queued: number) =>
      formatSummary(
        {
          exitCode: 0,
          scoring: NO_SCORING,
          research: { queued },
          discovery: NO_DISCOVERY,
          rates: { status: "read", date: "2026-12-03" },
          companies: [],
        },
        "Spain",
      );

    assert.ok(
      summary(3).includes(
        `${SCORING_LINE}\nResearch queue: 3 companies waiting. Run npm run research to research them.\n`,
      ),
      summary(3),
    );
    assert.ok(summary(0).includes(`${SCORING_LINE}\nResearch queue: 0 companies waiting.\n`));
    assert.match(
      summary(1),
      /^Research queue: 1 company waiting\. Run npm run research to research it\.$/m,
    );
  });

  test("puts a failed ECB request first under Failed", () => {
    const text = formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "failed", reason: "HTTP 503" },
        companies: [
          { name: "Acme", ats: "ashby", slug: "acme", status: "failed", reason: "HTTP 404" },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 1 company, 0 read, 1 failed.",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Failed:",
        "  ECB reference rates: HTTP 503",
        "  Acme (ashby): HTTP 404",
        "",
      ].join("\n"),
    );
  });

  test("prints control characters in the ECB reason as a space", () => {
    const text = formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "failed", reason: "bad\u001b[2J\nbody\u009b" },
        companies: [],
      },
      "Spain",
    );

    assert.match(text, /^ {2}ECB reference rates: bad {1}\[2J body {1}$/m);
    const controls = Array.from(text).filter((char) => {
      const code = char.charCodeAt(0);
      return (code <= 0x1f && char !== "\n") || (code >= 0x7f && code <= 0x9f);
    });
    assert.deepEqual(controls, []);
  });

  test("does not claim no changes when no company was read", () => {
    const text = formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "read", date: "2026-12-03" },
        companies: [
          { name: "Acme", ats: "ashby", slug: "acme", status: "failed", reason: "HTTP 404" },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 1 company, 0 read, 1 failed.",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Failed:",
        "  Acme (ashby): HTTP 404",
        "",
      ].join("\n"),
    );
  });

  test("replaces control characters in remote text with a space", () => {
    const text = formatSummary(
      {
        exitCode: 2,
        scoring: NO_SCORING,
        research: NO_RESEARCH,
        discovery: NO_DISCOVERY,
        rates: { status: "read", date: "2026-12-03" },
        companies: [
          {
            name: "n8n\u001b[2J",
            ats: "ashby",
            slug: "n8n",
            status: "read",
            open: 1,
            pass: 0,
            rejected: 0,
            new: [{ title: "Staff\rEngineer\u009b", url: "https://jobs.example/n8n/1\u0007" }],
            gone: [{ title: "Old\nRole", url: "https://jobs.example/n8n/2" }],
            back: [],
          },
          {
            name: "Acme\u0000",
            ats: "ashby",
            slug: "acme",
            status: "failed",
            reason: "bad\u001b]0;x\u0007",
          },
        ],
      },
      "Spain",
    );

    assert.equal(
      text,
      [
        "Scan finished: 2 companies, 1 read, 1 failed.",
        "",
        "n8n [2J  1 open   0 pass   +1 new   -1 gone   ~0 back",
        "",
        DISCOVERY_LINE,
        "",
        SCORING_LINE,
        RESEARCH_LINE,
        "",
        "Failed:",
        "  Acme  (ashby): bad ]0;x ",
        "",
        "New:",
        "  [n8n [2J] Staff Engineer   https://jobs.example/n8n/1 ",
        "",
        "Gone:",
        "  [n8n [2J] Old Role",
        "",
      ].join("\n"),
    );
  });
});

/** Seeds `dataDir` with the recorded fixture scan (no network). */
function seedFixtureScan(dataDir: string): void {
  const { status, stderr } = runProcess(["scan", "--fixtures"], dir, dataDir);
  assert.equal(status, 2, stderr);
}

/** Starts `dashboard` in process; resolves once the `Dashboard:` line is printed. */
async function startInProcess(
  env: Record<string, string | undefined>,
  args: string[] = [],
  cwd = dir,
) {
  const controller = new AbortController();
  let stdout = "";
  let stderr = "";
  let announce: (url: string) => void = () => undefined;
  const announced = new Promise<string>((resolve) => {
    announce = resolve;
  });
  const done = runCli(["dashboard", ...args], {
    cwd,
    env,
    signal: controller.signal,
    stdout: (text) => {
      stdout += text;
      const match = /^Dashboard: (http:\/\/\S+)$/m.exec(stdout);
      if (match?.[1]) announce(match[1]);
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  // A failed start settles `done` without a URL.
  const url = await Promise.race([announced, done.then(() => undefined)]);
  return {
    url,
    stdout: () => stdout,
    stderr: () => stderr,
    stop: () => {
      controller.abort();
      return done;
    },
    done,
  };
}

describe("cli: dashboard", { timeout: 30_000 }, () => {
  beforeEach(() => {
    fs.copyFileSync(fixtureScore, path.join(config, "score.json"));
  });

  test("an invalid score.json exits 1 naming the file, before listening", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const score = JSON.parse(fs.readFileSync(fixtureScore, "utf8")) as {
      criteria: { weight: number }[];
    };
    score.criteria[0] = { ...score.criteria[0], weight: (score.criteria[0]?.weight ?? 0) + 10 };
    fs.writeFileSync(path.join(config, "score.json"), JSON.stringify(score));

    const { code, stdout, stderr } = await runRecorded(["dashboard"], {
      JOB_SNIFFER_DATA_DIR: dataDir,
      PORT: "0",
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "score.json")), stderr);
    assert.match(stderr, /must sum to 100, not 110/);
    assert.doesNotMatch(stdout, /Dashboard:/);
  });

  test("a missing score.json exits 1 naming the file", async () => {
    fs.rmSync(path.join(config, "score.json"));
    const { code, stderr } = await runRecorded(["dashboard"], { PORT: "0" });
    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "score.json")), stderr);
  });
  test("PORT=0 prints the three startup lines, serves the page and stops on abort with 0", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const run = await startInProcess({ JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" });
    assert.ok(run.url, run.stderr());
    assert.match(run.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\/$/);
    const response = await fetch(run.url);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Intermediate Backend Engineer/);
    assert.deepEqual(run.stdout().trimEnd().split("\n"), [
      `Dashboard: ${run.url}`,
      `Data: ${path.join(dataDir, "jobs.db")}`,
      "Press Ctrl+C to stop.",
    ]);
    assert.equal(await run.stop(), 0);
  });

  test("a signal aborted before the start still stops cleanly", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const controller = new AbortController();
    controller.abort();
    const code = await runCli(["dashboard"], {
      cwd: dir,
      env: { JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" },
      signal: controller.signal,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    assert.equal(code, 0);
  });

  for (const port of ["http", "65536", "-1", "12.5"]) {
    test(`PORT=${port} exits 1 naming the value`, async () => {
      const dataDir = path.join(dir, "data-dir");
      seedFixtureScan(dataDir);
      const { code, stderr, stdout } = await runRecorded(["dashboard"], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: port,
      });
      assert.equal(code, 1);
      assert.ok(stderr.includes(`"${port}"`), stderr);
      assert.equal(stdout, "");
    });
  }

  test("parsePort defaults to 4321 and rejects invalid values", () => {
    assert.equal(parsePort(undefined), 4321);
    assert.equal(parsePort(""), 4321);
    assert.equal(parsePort("0"), 0);
    assert.equal(parsePort("65535"), 65_535);
    for (const bad of ["http", "65536", "-1", "1.5", " 80"])
      assert.equal(parsePort(bad), undefined, bad);
  });

  test("an occupied port exits 1 naming the port", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const blocker = net.createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = blocker.address() as net.AddressInfo;
      const { code, stderr } = await runRecorded(["dashboard"], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: String(port),
      });
      assert.equal(code, 1);
      assert.match(stderr, new RegExp(`Port ${String(port)} is in use\\.`));
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  test("an argument exits 1 with the usage", async () => {
    const { code, stderr } = await runRecorded(["dashboard", "--fixtures"]);
    assert.equal(code, 1);
    assert.match(stderr, /Usage: node src\/cli\.ts dashboard\n/);
  });

  test("a data directory without jobs.db exits 1 naming the path and the scan commands", async () => {
    const dataDir = path.join(dir, "missing-data");
    const { code, stderr } = await runRecorded(["dashboard"], {
      JOB_SNIFFER_DATA_DIR: dataDir,
      PORT: "0",
    });
    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(dataDir, "jobs.db")), stderr);
    assert.match(stderr, /npm run scan/);
    assert.match(stderr, /npm run scan:fixtures/);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("a migration-4 database is migrated: every offer reads new and a status can be saved", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const old = openDb(dataDir);
    old.exec("DROP TABLE discovered_companies; DROP TABLE offer_tracking; PRAGMA user_version = 4");
    old.close();

    const run = await startInProcess({ JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" });
    assert.ok(run.url, run.stderr());
    const list = await (await fetch(run.url)).text();
    const statuses = [...list.matchAll(/<span class="badge status-([a-z]+)">\1<\/span>/g)].map(
      (m) => m[1],
    );
    assert.ok(statuses.length > 0, "the list shows offers");
    assert.ok(
      statuses.every((status) => status === "new"),
      statuses.join(),
    );

    const id = /\/offers\/([1-9][0-9]*)/.exec(list)?.[1];
    assert.ok(id, "the list links an offer");
    const page = await (await fetch(new URL(`/offers/${id}`, run.url))).text();
    const token = /name="token" value="([^"]+)"/.exec(page)?.[1];
    assert.ok(token, "the offer page carries a token");
    const before = new Date().toISOString().slice(0, 10);
    const saved = await fetch(new URL(`/offers/${id}/tracking`, run.url), {
      method: "POST",
      redirect: "manual",
      headers: {
        Origin: new URL(run.url).origin,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token, status: "applied", note: "Sent CV." }),
    });
    const after = new Date().toISOString().slice(0, 10);
    assert.equal(saved.status, 303, await saved.text());
    const savedPage = await (await fetch(new URL(`/offers/${id}`, run.url))).text();
    assert.ok(savedPage.includes('<option value="applied" selected>applied</option>'));
    const savedOn = /Last saved ([0-9-]{10})\./.exec(savedPage)?.[1];
    assert.ok(savedOn === before || savedOn === after, String(savedOn));
    assert.equal(await run.stop(), 0);
  });

  test("without JOB_SNIFFER_DATA_DIR it reads data/ under the cwd", async () => {
    const { code, stderr } = await runRecorded(["dashboard"], { PORT: "0" });
    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(dir, "data", "jobs.db")), stderr);
  });

  test("an occupied port exits 1 with 'Port <port> is in use.'", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = blocker.address() as net.AddressInfo;
      const { code, stderr } = await runRecorded(["dashboard"], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: String(port),
      });
      assert.equal(code, 1);
      assert.ok(stderr.includes(`Port ${String(port)} is in use.`), stderr);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  test("requests leave jobs.db byte for byte unchanged", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const hash = () =>
      crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(dataDir, "jobs.db")))
        .digest("hex");
    const before = hash();
    const run = await startInProcess({ JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" });
    assert.ok(run.url, run.stderr());
    const list = await (await fetch(run.url)).text();
    const id = /\/offers\/([1-9][0-9]*)/.exec(list)?.[1];
    assert.ok(id, "the list links an offer");
    assert.equal((await fetch(new URL(`/offers/${id}`, run.url))).status, 200);
    assert.equal((await fetch(new URL("/nope", run.url))).status, 404);
    assert.equal(await run.stop(), 0);
    assert.equal(hash(), before);
    assert.equal(fs.existsSync(path.join(dataDir, "jobs.db-wal")), false);
  });

  test("a child process prints the URL, answers a request and exits 0 on SIGTERM", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    const env: NodeJS.ProcessEnv = { ...process.env, JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" };
    delete env.JOB_SNIFFER_CONFIG_DIR;
    const child = spawn(process.execPath, [cliPath, "dashboard"], { cwd: dir, env });
    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => {
        resolve(code);
      });
    });
    let stdout = "";
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`no Dashboard line, got: ${stdout}`));
      }, 15_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        const match = /^Dashboard: (http:\/\/\S+)$/m.exec(stdout);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    }).catch((error: unknown) => {
      child.kill("SIGKILL");
      throw error;
    });
    try {
      assert.equal((await fetch(url)).status, 200);
    } finally {
      child.kill("SIGTERM");
    }
    const code = await Promise.race([
      exited,
      new Promise<string>((resolve) =>
        setTimeout(() => {
          resolve("timeout");
        }, 10_000).unref(),
      ),
    ]);
    if (code === "timeout") child.kill("SIGKILL");
    assert.equal(code, 0);
  });
});

describe("cli: configuration directory", { timeout: 30_000 }, () => {
  const repoRoot = path.join(import.meta.dirname, "..");

  /** Copies the fixture radar, score and research files into `target` (created if needed). */
  function copyDashboardConfig(target: string): void {
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(fixtureRadar, path.join(target, "radar.json"));
    fs.copyFileSync(fixtureScore, path.join(target, "score.json"));
    fs.copyFileSync(fixtureResearch, path.join(target, "research.json"));
  }

  for (const command of ["scan", "research", "dashboard"]) {
    test(`${command} without config/ exits 1 naming it and config.example/, before any request or database`, async () => {
      fs.rmSync(config, { recursive: true });
      const dataDir = path.join(dir, "data");
      const { code, stdout, stderr, requests, prompts } = await runRecorded([command], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: "0",
      });

      assert.equal(code, 1);
      assert.ok(stderr.includes(config), stderr);
      assert.match(stderr, /config\.example\//);
      assert.doesNotMatch(stdout, /Dashboard:/);
      assert.deepEqual(requests, []);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(dataDir), false);
    });
  }

  test("a JOB_SNIFFER_CONFIG_DIR that does not exist is named", async () => {
    const missing = path.join(dir, "nowhere");
    const { code, stderr } = await runRecorded(["scan"], {
      JOB_SNIFFER_CONFIG_DIR: missing,
      JOB_SNIFFER_DATA_DIR: path.join(dir, "data"),
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(missing), stderr);
    assert.match(stderr, /config\.example\//);
  });

  for (const command of ["scan", "research", "dashboard"]) {
    test(`${command} with config/ but no radar.json exits 1 naming config/radar.json`, async () => {
      copyDashboardConfig(config);
      fs.copyFileSync(fixtureProfile, path.join(config, "profile.md"));
      fs.rmSync(path.join(config, "radar.json"));
      const dataDir = path.join(dir, "data");
      const { code, stdout, stderr, requests, prompts } = await runRecorded([command], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: "0",
      });

      assert.equal(code, 1);
      assert.ok(stderr.includes(path.join(config, "radar.json")), stderr);
      assert.match(stderr, /cannot read the file/);
      assert.doesNotMatch(stdout, /Dashboard:/);
      assert.deepEqual(requests, []);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(dataDir), false);
    });
  }

  for (const command of ["scan", "research", "dashboard"]) {
    test(`${command} with config/ but no research.json exits 1 naming config/research.json`, async () => {
      copyDashboardConfig(config);
      for (const name of ["filter.json", "profile.md"] as const) {
        fs.copyFileSync(
          name === "filter.json" ? fixtureFilter : fixtureProfile,
          path.join(config, name),
        );
      }
      writeNoDiscovery();
      fs.writeFileSync(path.join(config, "watchlist.json"), "[]");
      fs.rmSync(path.join(config, "research.json"));
      const dataDir = path.join(dir, "data");
      const { code, stdout, stderr, requests, prompts } = await runRecorded([command], {
        JOB_SNIFFER_DATA_DIR: dataDir,
        PORT: "0",
      });

      assert.equal(code, 1);
      assert.ok(stderr.includes(path.join(config, "research.json")), stderr);
      assert.match(stderr, /cannot read the file/);
      assert.doesNotMatch(stdout, /Dashboard:/);
      assert.deepEqual(requests, []);
      assert.deepEqual(prompts, []);
      assert.equal(fs.existsSync(dataDir), false);
    });
  }

  test("a research.json with the fixed key hiring_country stops a scan before any request or database", async () => {
    copyDashboardConfig(config);
    fs.copyFileSync(fixtureFilter, path.join(config, "filter.json"));
    writeNoDiscovery();
    fs.writeFileSync(path.join(config, "watchlist.json"), "[]");
    fs.writeFileSync(
      path.join(config, "research.json"),
      JSON.stringify([{ key: "hiring_country", heading: "Hiring", description: "hiring" }]),
    );
    const dataDir = path.join(dir, "data");
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: dataDir,
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "research.json")), stderr);
    assert.match(stderr, /hiring_country is a fixed section/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("a research.json with an empty heading stops the dashboard naming the file", async () => {
    copyDashboardConfig(config);
    fs.writeFileSync(
      path.join(config, "research.json"),
      JSON.stringify([{ key: "on_call", heading: "", description: "on-call work" }]),
    );
    const { code, stdout, stderr } = await runRecorded(["dashboard"], { PORT: "0" });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "research.json")), stderr);
    assert.match(stderr, /"heading" must be one non-empty line/);
    assert.equal(stdout, "");
  });

  test("an invalid radar.json stops the dashboard naming the file and the key", async () => {
    copyDashboardConfig(config);
    const radar = JSON.parse(fs.readFileSync(fixtureRadar, "utf8")) as Record<string, unknown>;
    delete radar.currency;
    fs.writeFileSync(path.join(config, "radar.json"), JSON.stringify(radar));
    const { code, stdout, stderr } = await runRecorded(["dashboard"], { PORT: "0" });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "radar.json")), stderr);
    assert.match(stderr, /"currency" is missing/);
    assert.equal(stdout, "");
  });

  test("an invalid radar.json stops a scan before any request or database", async () => {
    fs.writeFileSync(
      path.join(config, "radar.json"),
      JSON.stringify({
        country: { code: "es", name: "Spain" },
        currency: "EUR",
        salary: { minPerYear: 70000, targetPerYear: 85000 },
      }),
    );
    const dataDir = path.join(dir, "data");
    const { code, stderr, requests } = await runRecorded(["scan"], {
      JOB_SNIFFER_DATA_DIR: dataDir,
    });

    assert.equal(code, 1);
    assert.ok(stderr.includes(path.join(config, "radar.json")), stderr);
    assert.match(stderr, /"country\.code" must be two capital letters/);
    assert.deepEqual(requests, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("JOB_SNIFFER_CONFIG_DIR=test/fixtures lets the dashboard start without config/", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    fs.rmSync(config, { recursive: true });
    const run = await startInProcess(
      { JOB_SNIFFER_CONFIG_DIR: "test/fixtures", JOB_SNIFFER_DATA_DIR: dataDir, PORT: "0" },
      [],
      repoRoot,
    );

    assert.ok(run.url, run.stderr());
    assert.equal((await fetch(run.url)).status, 200);
    assert.equal(await run.stop(), 0);
  });

  test("a relative JOB_SNIFFER_CONFIG_DIR counts from the working directory", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    fs.rmSync(config, { recursive: true });
    copyDashboardConfig(path.join(dir, "my", "settings"));
    const run = await startInProcess({
      JOB_SNIFFER_CONFIG_DIR: path.join("my", "settings"),
      JOB_SNIFFER_DATA_DIR: dataDir,
      PORT: "0",
    });

    assert.ok(run.url, run.stderr());
    assert.equal(await run.stop(), 0);
  });

  test("an empty JOB_SNIFFER_CONFIG_DIR counts as unset: config/ is read", async () => {
    const dataDir = path.join(dir, "data-dir");
    seedFixtureScan(dataDir);
    copyDashboardConfig(config);
    const run = await startInProcess({
      JOB_SNIFFER_CONFIG_DIR: "",
      JOB_SNIFFER_DATA_DIR: dataDir,
      PORT: "0",
    });

    assert.ok(run.url, run.stderr());
    assert.equal(await run.stop(), 0);
  });

  test("a live scan reads every file from JOB_SNIFFER_CONFIG_DIR, not from config/", async () => {
    const elsewhere = path.join(dir, "elsewhere");
    copyDashboardConfig(elsewhere);
    fs.copyFileSync(fixtureFilter, path.join(elsewhere, "filter.json"));
    fs.copyFileSync(fixtureProfile, path.join(elsewhere, "profile.md"));
    fs.writeFileSync(
      path.join(elsewhere, "discovery.json"),
      JSON.stringify({ sources: [], limit: 0 }),
    );
    fs.writeFileSync(
      path.join(elsewhere, "watchlist.json"),
      JSON.stringify([{ name: "Acme", ats: "ashby", slug: "acme" }]),
    );
    const emptyBoard: FetchText = (url) => Promise.resolve(emptyBoardBody(url));
    const { code, stdout, stderr } = await runRecorded(
      ["scan"],
      { JOB_SNIFFER_CONFIG_DIR: elsewhere, JOB_SNIFFER_DATA_DIR: path.join(dir, "data") },
      emptyBoard,
    );

    assert.equal(code, 0, stderr);
    assert.match(stdout, /^Scan finished: 1 company, 1 read, 0 failed\.$/m);
  });
});

describe("cli: config-check", () => {
  const repoRoot = path.join(import.meta.dirname, "..");
  const FILES = [
    "radar.json",
    "profile.md",
    "filter.json",
    "score.json",
    "research.json",
    "discovery.json",
    "watchlist.json",
  ];

  /** Replaces `config/` with a copy of `config.example/`. */
  function copyExample(): void {
    fs.rmSync(config, { recursive: true });
    fs.cpSync(path.join(repoRoot, "config.example"), config, { recursive: true });
  }

  /** Runs `config-check` in process; the fakes reject and record every request and prompt. */
  async function check(args: string[] = [], env: Record<string, string | undefined> = {}) {
    const dataDir = path.join(dir, "data");
    const result = await runRecorded(["config-check", ...args], {
      JOB_SNIFFER_DATA_DIR: dataDir,
      ...env,
    });
    return { ...result, dataDir };
  }

  test("a copy of config.example/ prints the directory and seven ok lines, exit 0, no request, call or database", async () => {
    copyExample();
    const { code, stdout, stderr, requests, prompts, dataDir } = await check();

    assert.equal(code, 0, stderr);
    assert.equal(
      stdout,
      [`Configuration directory: ${config}`, ...FILES.map((name) => `ok ${name}`), ""].join("\n"),
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("weights summing to 90 and an empty profile.md give five ok lines and two problem lines, exit 1", async () => {
    copyExample();
    const scoreFile = path.join(config, "score.json");
    const score = JSON.parse(fs.readFileSync(scoreFile, "utf8")) as {
      criteria: { weight: number }[];
    };
    const [first] = score.criteria;
    assert.ok(first);
    first.weight -= 10;
    fs.writeFileSync(scoreFile, JSON.stringify(score));
    fs.writeFileSync(path.join(config, "profile.md"), "  \n");
    const { code, stdout, requests, prompts, dataDir } = await check();

    assert.equal(code, 1);
    const lines = stdout.trimEnd().split("\n");
    assert.equal(lines[0], `Configuration directory: ${config}`);
    assert.deepEqual(
      lines.filter((line) => line.startsWith("ok ")),
      ["radar.json", "filter.json", "research.json", "discovery.json", "watchlist.json"].map(
        (name) => `ok ${name}`,
      ),
    );
    assert.equal(lines[2], "profile.md: missing or empty");
    assert.equal(lines[4], "score.json: the weights must sum to 100, not 90");
    assert.equal(lines.length, 8);
    assert.deepEqual(requests, []);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("without config/ it names the directory, config.example/ and /radar-setup, exit 1", async () => {
    fs.rmSync(config, { recursive: true });
    const { code, stdout, stderr, requests, prompts, dataDir } = await check();

    assert.equal(code, 1);
    assert.equal(stdout, `Configuration directory: ${config}\n`);
    assert.ok(stderr.includes(config), stderr);
    assert.match(stderr, /config\.example\//);
    assert.match(stderr, /\/radar-setup/);
    assert.deepEqual(requests, []);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("JOB_SNIFFER_CONFIG_DIR=test/fixtures checks the fixture files, exit 0", async () => {
    fs.rmSync(config, { recursive: true });
    const { code, stdout, stderr, requests, prompts, dataDir } = await check([], {
      JOB_SNIFFER_CONFIG_DIR: path.relative(dir, path.join(repoRoot, "test", "fixtures")),
    });

    assert.equal(code, 0, stderr);
    assert.equal(
      stdout,
      [
        `Configuration directory: ${path.join(repoRoot, "test", "fixtures")}`,
        ...FILES.map((name) => `ok ${name}`),
        "",
      ].join("\n"),
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("an option prints the usage and exits 1", async () => {
    copyExample();
    const { code, stdout, stderr } = await check(["--fixtures"]);

    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Usage: node src\/cli\.ts config-check\n$/);
  });

  test("a key name holding an escape character is printed without it", async () => {
    copyExample();
    const radarFile = path.join(config, "radar.json");
    const radar = JSON.parse(fs.readFileSync(radarFile, "utf8")) as Record<string, unknown>;
    radar["\u001b[31mred"] = 1;
    fs.writeFileSync(radarFile, JSON.stringify(radar));
    const { code, stdout } = await check();

    assert.equal(code, 1);
    assert.equal(stdout.includes("\u001b"), false);
    assert.match(stdout, /^radar\.json: " \[31mred" is not a known key$/m);
  });
});
