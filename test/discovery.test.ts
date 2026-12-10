import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { UnexpectedShapeError } from "../src/ats/shape.ts";
import type { Offer } from "../src/ats/types.ts";
import { ClaudeError, type RunClaude } from "../src/claude.ts";
import { openDb } from "../src/db.ts";
import {
  companyKey,
  discover,
  type DiscoveryConfig,
  loadDiscoveryConfig,
  outcomeOf,
} from "../src/discovery.ts";
import { FetchError, type FetchText } from "../src/fetch.ts";
import type { Verification } from "../src/prompts/verify.ts";
import type { WatchlistEntry } from "../src/watchlist.ts";
import { isControl } from "../src/printable.ts";
import { loadRadarConfig } from "../src/radar.ts";

describe("loadDiscoveryConfig", () => {
  let dir = "";
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(content: unknown): string {
    const file = path.join(dir, "discovery.json");
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    return file;
  }

  const rejects = (content: unknown, problem: RegExp): void => {
    const file = writeConfig(content);
    assert.throws(
      () => loadDiscoveryConfig(file),
      (error: Error) => error.message.includes(file) && problem.test(error.message),
    );
  };

  test("reads a valid file", () => {
    const config = { sources: ["justjoinit", "workremotely"], limit: 5 };
    assert.deepEqual(loadDiscoveryConfig(writeConfig(config)), config);
  });

  test("the fixture file enables all three sources with limit 10", () => {
    const file = path.join(import.meta.dirname, "fixtures", "discovery.json");
    assert.deepEqual(loadDiscoveryConfig(file), {
      sources: ["workremotely", "europeanremote", "justjoinit"],
      limit: 10,
    });
  });

  test("an empty source list is accepted", () => {
    assert.deepEqual(loadDiscoveryConfig(writeConfig({ sources: [], limit: 0 })), {
      sources: [],
      limit: 0,
    });
  });

  test("a missing file names the file", () => {
    const file = path.join(dir, "nothing-here.json");
    assert.throws(
      () => loadDiscoveryConfig(file),
      (error: Error) =>
        error.message.includes(file) && error.message.includes("cannot read the file"),
    );
  });

  test("invalid JSON names the file", () => {
    rejects("{ sources: ", /not valid JSON/);
  });

  test("a body that is not an object is rejected", () => {
    rejects([], /must be a JSON object/);
  });

  test("an unknown source is named", () => {
    rejects({ sources: ["workremotely", "nextleveljobs"], limit: 1 }, /"nextleveljobs"/);
  });

  test("a source that is not a string is rejected", () => {
    rejects({ sources: [7], limit: 1 }, /sources\[0\]/);
  });

  test("a duplicate source is named", () => {
    rejects({ sources: ["justjoinit", "justjoinit"], limit: 1 }, /"justjoinit".*more than once/);
  });

  test("sources must be a list", () => {
    rejects({ sources: "justjoinit", limit: 1 }, /"sources" must be a list/);
  });

  for (const limit of [-1, 1.5, "20", null]) {
    test(`a limit of ${JSON.stringify(limit)} must be a whole number from 0`, () => {
      rejects({ sources: [], limit }, /"limit" must be a whole number from 0/);
    });
  }

  test("an unknown key is named", () => {
    rejects({ sources: [], limit: 1, maxPages: 2 }, /"maxPages" is not a known key/);
  });

  test("a missing key is named", () => {
    rejects({ sources: [] }, /"limit" is missing/);
  });
});

describe("companyKey", () => {
  test("case, accents, punctuation and a legal suffix do not count", () => {
    assert.equal(companyKey("Acme Inc."), "acme");
    assert.equal(companyKey("ACME"), "acme");
    assert.equal(companyKey("Ácme sp. z o.o."), "acme");
  });

  test("other recorded legal suffixes are dropped", () => {
    assert.equal(companyKey("Fabrity S.A."), "fabrity");
    assert.equal(companyKey("TQLO SP. Z O.O."), "tqlo");
    assert.equal(companyKey("Acme GmbH"), "acme");
    assert.equal(companyKey("Acme, LLC"), "acme");
    assert.equal(companyKey("Acme Ltd"), "acme");
  });

  test("a different word is a different company", () => {
    assert.notEqual(companyKey("Acme Labs"), companyKey("Acme"));
    assert.equal(companyKey("Acme Labs"), "acmelabs");
  });

  test("a suffix is dropped only at the end and never empties the name", () => {
    assert.equal(companyKey("AB Tech"), "abtech");
    assert.equal(companyKey("AB"), "ab");
  });

  test("the Polish ł counts as l", () => {
    assert.equal(companyKey("Łódź Labs"), "lodzlabs");
  });

  test("other letters NFKD does not decompose are folded", () => {
    assert.equal(companyKey("Søren AS"), "soren");
    assert.equal(companyKey("Æther"), "aether");
    assert.equal(companyKey("Œuvre"), "oeuvre");
    assert.equal(companyKey("Straße GmbH"), "strasse");
    assert.equal(companyKey("Đorđe"), "dorde");
  });

  test("non-Latin letters and digits stay in the key", () => {
    assert.equal(companyKey("Яндекс"), "яндекс");
    assert.equal(companyKey("Яндекс Ltd"), "яндекс");
    assert.equal(companyKey("東京 Labs"), "東京labs");
    assert.equal(companyKey("Ελλάδα"), "ελλαδα");
  });

  test("a name of only punctuation gives an empty key", () => {
    assert.equal(companyKey("--- & ..."), "");
  });
});

describe("outcomeOf", () => {
  const answer = (overrides: Partial<Verification>): Verification => ({
    kind: "product",
    summary: "Builds a database platform.",
    hiresInCountry: "yes",
    ats: "ashby",
    atsSlug: "acme",
    careersUrl: null,
    reason: "Own product, hires across Europe.",
    ...overrides,
  });

  test("an intermediary is blocked, whatever else the answer says", () => {
    assert.equal(outcomeOf(answer({ kind: "intermediary" })), "blocked");
    assert.equal(outcomeOf(answer({ kind: "intermediary", hiresInCountry: "no" })), "blocked");
  });

  test("a product company that does not hire in the country is not_eligible, even on a supported ATS", () => {
    assert.equal(outcomeOf(answer({ hiresInCountry: "no" })), "not_eligible");
    assert.equal(
      outcomeOf(answer({ hiresInCountry: "no", ats: "other", atsSlug: null })),
      "not_eligible",
    );
  });

  test("an unclear company goes to check manually", () => {
    assert.equal(outcomeOf(answer({ kind: "unclear" })), "manual");
  });

  test("a product company on another or unknown ATS goes to check manually", () => {
    assert.equal(outcomeOf(answer({ ats: "other", atsSlug: null })), "manual");
    assert.equal(outcomeOf(answer({ ats: "unknown", atsSlug: null })), "manual");
  });

  test("a product company on a supported ATS goes to the board check", () => {
    for (const ats of ["ashby", "greenhouse", "lever", "workable"] as const) {
      assert.equal(outcomeOf(answer({ ats })), "board_check");
    }
  });

  test("hiresInCountry unknown goes to the board check like yes", () => {
    assert.equal(
      outcomeOf(answer({ ats: "greenhouse", hiresInCountry: "unknown" })),
      "board_check",
    );
  });
});

// discover: sources, names, verification and the board check.

const sourcesDir = path.join(import.meta.dirname, "fixtures", "sources");
/** The fixture country, which the recorded WorkRemotely.eu list is filtered to. */
const COUNTRY = loadRadarConfig(path.join(import.meta.dirname, "fixtures", "radar.json")).country;
const WR = "https://workremotely.eu/api/jobs";
const ER =
  "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md";
const JJ = "https://justjoin.it/job-offers/remote";
const ALL: DiscoveryConfig["sources"] = ["workremotely", "europeanremote", "justjoinit"];

const recorded: Record<string, string> = {
  [WR]: fs.readFileSync(path.join(sourcesDir, "workremotely", "jobs.json"), "utf8"),
  [ER]: fs.readFileSync(path.join(sourcesDir, "europeanremote", "readme.md"), "utf8"),
  [JJ]: fs.readFileSync(path.join(sourcesDir, "justjoinit", "remote.html"), "utf8"),
};

/** Answers each source URL from `bodies` (recorded pages by default); an Error is thrown. */
function sourceFetch(bodies: Record<string, string | Error> = {}) {
  const urls: string[] = [];
  const fetchText: FetchText = (url) => {
    urls.push(url);
    const body = url in bodies ? bodies[url] : recorded[url];
    if (body === undefined) return Promise.reject(new Error(`unexpected request ${url}`));
    return body instanceof Error ? Promise.reject(body) : Promise.resolve(body);
  };
  return { fetchText, urls };
}

/** A WorkRemotely.eu list body with one job open to the fixture country per name, ids `x`, `x1`, `x2`… */
const wrJobs = (...names: string[]) =>
  JSON.stringify({
    jobs: names.map((company, index) => ({
      id: index === 0 ? "x" : `x${String(index)}`,
      company,
      eligible: [COUNTRY.code],
    })),
  });
const erRow = (name: string) => `| [${name}](https://europeanremote.com/teams/x) | X |`;
const jjPage = (...names: string[]) =>
  `<script>self.__next_f.push([1,${JSON.stringify(
    `5:${JSON.stringify({ offers: names.map((companyName) => ({ companyName })) })}\n`,
  )}])</script>`;

const product = (overrides: Partial<Verification> = {}): Verification => ({
  kind: "product",
  summary: "Builds its own product.",
  hiresInCountry: "yes",
  ats: "other",
  atsSlug: null,
  careersUrl: "https://careers.example/jobs",
  reason: "Own product.",
  ...overrides,
});

interface ClaudeCall {
  prompt: string;
  model: string;
  tools: string[];
}

/** A fake `runClaude` answering by the recording key; a missing key answers "unclear". */
function fakeClaude(answers: Record<string, unknown> = {}) {
  const calls: ClaudeCall[] = [];
  const run: RunClaude = (prompt, { model, tools, parse }) => {
    calls.push({ prompt, model, tools });
    const key = /Recording: verify\/(\S+)$/.exec(prompt)?.[1] ?? "";
    const answer = answers[key] ?? product({ kind: "unclear" });
    try {
      return Promise.resolve(parse(answer));
    } catch (error) {
      return Promise.reject(new ClaudeError(String(error), { cause: error }));
    }
  };
  const keys = () => calls.map((call) => /Recording: verify\/(\S+)$/.exec(call.prompt)?.[1]);
  return { run, calls, keys };
}

/** Waits `count` turns of the event loop: lets other calls run, without a timer. */
async function ticks(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** A fake board reader: an Error in `boards` is thrown, anything else answers with no offers. */
function fakeBoards(boards: Record<string, Error> = {}) {
  const read: string[] = [];
  const readBoard = (entry: WatchlistEntry): Promise<Offer[]> => {
    read.push(`${entry.ats}/${entry.slug}`);
    const error = boards[entry.slug];
    return error ? Promise.reject(error) : Promise.resolve([]);
  };
  return { readBoard, read };
}

describe("discover", () => {
  let dataDir = "";
  let db: DatabaseSync;
  let stderr: string[] = [];
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
    db = openDb(dataDir);
    stderr = [];
  });
  afterEach(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 4, 10, 0, clock++)).toISOString();

  const run = (
    options: {
      config?: Partial<DiscoveryConfig>;
      fetchText?: FetchText;
      claude?: ReturnType<typeof fakeClaude>;
      boards?: ReturnType<typeof fakeBoards>;
      watchlist?: WatchlistEntry[];
    } = {},
  ) =>
    discover({
      db,
      fetchText: options.fetchText ?? sourceFetch().fetchText,
      runClaude: (options.claude ?? fakeClaude()).run,
      readBoard: (options.boards ?? fakeBoards()).readBoard,
      config: { sources: ALL, limit: 0, ...options.config },
      watchlist: options.watchlist ?? [],
      country: COUNTRY,
      now,
      stderr: (text) => stderr.push(text),
    });

  const rows = () =>
    db
      .prepare(
        "SELECT name, name_key, sources, status, verify_failures FROM discovered_companies ORDER BY name_key",
      )
      .all()
      .map((row) => ({ ...row }));
  const statusOf = (key: string) =>
    db.prepare("SELECT status FROM discovered_companies WHERE name_key = ?").get(key)?.status;

  test("sends one request per enabled source and stores every name from the recordings", async () => {
    const { fetchText, urls } = sourceFetch();

    const result = await run({ fetchText });

    assert.deepEqual(urls, [WR, ER, JJ]);
    assert.deepEqual(
      rows().map((row) => row.name),
      [
        "1Password",
        "Epam",
        "EPAM Systems",
        "GitLab",
        "Horizon3",
        "Newxel",
        "Rublon",
        "Supabase",
        "Svitla Systems",
        "XTB",
      ].sort((a, b) => companyKey(a).localeCompare(companyKey(b))),
    );
    assert.equal(result.sources, 3);
    assert.equal(result.listed, 10);
    assert.equal(result.new, 10);
    assert.deepEqual(result.failures, []);
  });

  test("reads only the enabled sources, and none with an empty list", async () => {
    const some = sourceFetch();
    await run({ fetchText: some.fetchText, config: { sources: ["justjoinit"] } });
    assert.deepEqual(some.urls, [JJ]);

    const none = sourceFetch();
    const result = await run({ fetchText: none.fetchText, config: { sources: [] } });
    assert.deepEqual(none.urls, []);
    assert.equal(result.listed, 0);
  });

  test("names are merged across sources into one company, verified once", async () => {
    const { fetchText } = sourceFetch({
      [WR]: wrJobs("Acme Inc."),
      [JJ]: jjPage("ACME", "Globex"),
    });
    const claude = fakeClaude();

    const result = await run({
      fetchText,
      claude,
      config: { sources: ["workremotely", "justjoinit"], limit: 10 },
    });

    assert.deepEqual(rows(), [
      {
        name: "Acme Inc.",
        name_key: "acme",
        sources: '["workremotely","justjoinit"]',
        status: "manual",
        verify_failures: 0,
      },
      {
        name: "Globex",
        name_key: "globex",
        sources: '["justjoinit"]',
        status: "manual",
        verify_failures: 0,
      },
    ]);
    assert.deepEqual(claude.keys(), ["acme", "globex"]);
    assert.equal(result.listed, 2);
    assert.equal(result.new, 2);
  });

  test("a name on the watchlist is not stored, verified or counted as listed", async () => {
    const { fetchText } = sourceFetch({ [ER]: [erRow("GitLab Inc."), erRow("Acme")].join("\n") });
    const claude = fakeClaude();

    const result = await run({
      fetchText,
      claude,
      config: { sources: ["europeanremote"], limit: 10 },
      watchlist: [{ name: "GitLab", ats: "greenhouse", slug: "gitlab" }],
    });

    assert.deepEqual(
      rows().map((row) => row.name_key),
      ["acme"],
    );
    assert.deepEqual(claude.keys(), ["acme"]);
    assert.equal(result.listed, 1);
    assert.equal(result.new, 1);
  });

  test("a source answering HTTP 503 is a named failure; the others are read and stored rows stay unchanged", async () => {
    await run({ config: { sources: ["workremotely"] } });
    const before = db.prepare("SELECT * FROM discovered_companies ORDER BY id").all();

    const { fetchText, urls } = sourceFetch({ [WR]: new FetchError("HTTP 503", { status: 503 }) });
    const result = await run({ fetchText });

    assert.deepEqual(urls, [WR, ER, JJ]);
    assert.deepEqual(result.failures, [
      { kind: "source", name: "WorkRemotely.eu", reason: "HTTP 503" },
    ]);
    assert.deepEqual(
      db
        .prepare(
          "SELECT * FROM discovered_companies WHERE sources = '[\"workremotely\"]' ORDER BY id",
        )
        .all(),
      before,
    );
    assert.equal(statusOf("rublon"), "pending");
  });

  test("a source page without companies is a named failure", async () => {
    const broken = fs.readFileSync(path.join(sourcesDir, "europeanremote", "broken.md"), "utf8");
    const { fetchText } = sourceFetch({ [ER]: broken });

    const result = await run({ fetchText, config: { sources: ["europeanremote"] } });

    assert.deepEqual(result.failures, [
      {
        kind: "source",
        name: "EuropeanRemote",
        reason: "no companies found (the page format may have changed)",
      },
    ]);
    assert.deepEqual(rows(), []);
  });

  test("a source page of the wrong shape is a named failure", async () => {
    const { fetchText } = sourceFetch({ [JJ]: "<html></html>" });

    const result = await run({ fetchText, config: { sources: ["justjoinit"] } });

    const [failure, ...others] = result.failures;
    assert.ok(failure);
    assert.deepEqual(others, []);
    assert.equal(failure.name, "Just Join IT");
    assert.match(failure.reason, /Unexpected page shape/);
  });

  test("an error that is not a fetch or shape failure ends discovery", async () => {
    const { fetchText } = sourceFetch({ [WR]: new TypeError("bug") });
    await assert.rejects(run({ fetchText, config: { sources: ["workremotely"] } }), TypeError);
  });

  test("verification uses Haiku, exactly WebSearch and WebFetch, with the name in the data block", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Supabase") });
    const claude = fakeClaude();

    await run({ fetchText, claude, config: { sources: ["workremotely"], limit: 1 } });

    assert.equal(claude.calls.length, 1);
    const [call] = claude.calls;
    assert.ok(call);
    assert.equal(call.model, "haiku");
    assert.deepEqual(call.tools, ["WebSearch", "WebFetch"]);
    const { prompt } = call;
    const block = prompt.slice(prompt.indexOf("<company_data>"), prompt.indexOf("</company_data>"));
    assert.match(block, /Name: Supabase/);
    assert.match(block, /Found on: WorkRemotely\.eu/);
    assert.match(block, /Link: https:\/\/workremotely\.eu\/go\/x/);
    assert.ok(prompt.includes(`people living in ${COUNTRY.name}`), "the prompt names the country");
  });

  test("each outcome is stored and listed", async () => {
    const claude = fakeClaude({
      supabase: product({ ats: "ashby", atsSlug: "supabase", hiresInCountry: "unknown" }),
      newxel: product({ kind: "intermediary", reason: "Staffing agency." }),
      xtb: product({
        ats: "other",
        careersUrl: "https://xtb.example/careers",
        reason: "Own careers site.",
      }),
      horizon3: product({ hiresInCountry: "no", ats: "ashby", atsSlug: "horizon3" }),
    });
    const boards = fakeBoards();

    const result = await run({ claude, boards, config: { sources: ["workremotely"], limit: 10 } });

    assert.deepEqual(boards.read, ["ashby/supabase"]);
    assert.equal(statusOf("supabase"), "watched");
    assert.equal(statusOf("newxel"), "blocked");
    assert.equal(statusOf("xtb"), "manual");
    assert.equal(statusOf("horizon3"), "not_eligible");
    assert.deepEqual(result.outcomes, {
      watched: [{ name: "Supabase", ats: "ashby", slug: "supabase" }],
      manual: [
        { name: "XTB", careersUrl: "https://xtb.example/careers", reason: "Own careers site." },
      ],
      blocked: [{ name: "Newxel", reason: "Staffing agency." }],
      notEligible: [{ name: "Horizon3" }],
    });
    assert.equal(result.verified, 4);
    assert.equal(result.waiting, 0);
    assert.deepEqual(result.failures, []);
  });

  for (const [label, error] of [
    ["HTTP 404", new FetchError("HTTP 404", { status: 404 })],
    ["an unexpected shape", new UnexpectedShapeError("jobs must be an array")],
  ] as const) {
    test(`a board answering ${label} sends the company to check manually, without a failure`, async () => {
      const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme") });
      const claude = fakeClaude({ acme: product({ ats: "lever", atsSlug: "acme" }) });

      const result = await run({
        fetchText,
        claude,
        boards: fakeBoards({ acme: error }),
        config: { sources: ["workremotely"], limit: 1 },
      });

      assert.equal(statusOf("acme"), "manual");
      assert.deepEqual(result.failures, []);
      assert.equal(result.outcomes.manual.length, 1);
      assert.match(result.outcomes.manual[0]?.reason ?? "", /Lever board "acme"/);
      assert.equal(
        db.prepare("SELECT reason FROM discovered_companies").get()?.reason,
        result.outcomes.manual[0]?.reason,
      );
    });
  }

  for (const [label, error] of [
    ["times out", new FetchError("Request timed out after 15000 ms", {})],
    ["answers HTTP 500", new FetchError("HTTP 500", { status: 500 })],
  ] as const) {
    test(`a board that ${label} leaves the company pending with a named failure`, async () => {
      const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme") });
      const claude = fakeClaude({ acme: product({ ats: "ashby", atsSlug: "acme" }) });

      const result = await run({
        fetchText,
        claude,
        boards: fakeBoards({ acme: error }),
        config: { sources: ["workremotely"], limit: 1 },
      });

      assert.deepEqual(
        rows().map((row) => [row.status, row.verify_failures]),
        [["pending", 1]],
      );
      assert.deepEqual(result.failures, [
        { kind: "verification", name: "Acme", reason: `Ashby board "acme": ${error.message}` },
      ]);
      assert.equal(result.verified, 0);
      assert.deepEqual(stderr, [
        "Verifying [Acme] (1/1)...\n",
        `Quick verification of Acme failed: Ashby board "acme": ${error.message}\n`,
      ]);
    });
  }

  test("an invalid answer leaves the company pending, is logged and named, and is tried again next scan", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme") });
    const claude = fakeClaude({ acme: product({ kind: "agency" as Verification["kind"] }) });
    const options = { fetchText, claude, config: { sources: ["workremotely" as const], limit: 1 } };

    const first = await run(options);

    assert.deepEqual(
      rows().map((row) => [row.status, row.verify_failures]),
      [["pending", 1]],
    );
    const [failure, ...others] = first.failures;
    assert.ok(failure);
    assert.deepEqual(others, []);
    assert.equal(failure.kind, "verification");
    assert.equal(failure.name, "Acme");
    assert.match(failure.reason, /"kind"/);
    assert.match(stderr.join(""), /Quick verification of Acme failed: .*"kind"/);

    await run(options);
    assert.deepEqual(claude.keys(), ["acme", "acme"]);
    assert.equal(rows()[0]?.verify_failures, 2);
  });

  test("the verification failure line on stderr has no control or bidi character", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme") });
    const runClaude: RunClaude = () => Promise.reject(new ClaudeError("bad\u001b[2J answer\u202e"));

    await discover({
      db,
      fetchText,
      runClaude,
      readBoard: fakeBoards().readBoard,
      config: { sources: ["workremotely"], limit: 1 },
      watchlist: [],
      country: COUNTRY,
      now,
      stderr: (text) => stderr.push(text),
    });

    assert.deepEqual(stderr, [
      "Verifying [Acme] (1/1)...\n",
      "Quick verification of Acme failed: bad [2J answer \n",
    ]);
    assert.deepEqual(Array.from((stderr[1] ?? "").slice(0, -1)).filter(isControl), []);
  });

  test("a progress line on stderr comes before each verification call, with no control character", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme", "Globex") });
    await run({ fetchText, config: { sources: ["workremotely"], limit: 0 } });
    // Source names arrive cleaned, so a stored name is the only way to reach the progress line.
    db.prepare("UPDATE discovered_companies SET name = ? WHERE name = 'Globex'").run(
      "Glo\u001b[2Jbex\u202e",
    );
    const events: string[] = [];
    const runClaude: RunClaude = (prompt, { parse }) => {
      events.push(`call ${/Recording: verify\/(\S+)$/.exec(prompt)?.[1] ?? ""}`);
      return Promise.resolve(parse(product({ kind: "unclear" })));
    };

    await discover({
      db,
      fetchText,
      runClaude,
      readBoard: fakeBoards().readBoard,
      config: { sources: ["workremotely"], limit: 5 },
      watchlist: [],
      country: COUNTRY,
      now,
      stderr: (text) => events.push(text),
    });

    assert.deepEqual(events, [
      "Verifying [Acme] (1/2)...\n",
      "call acme",
      "Verifying [Glo [2Jbex ] (2/2)...\n",
      "call globex",
    ]);
  });

  test("a pending company whose name was added to the watchlist is not verified and not waiting", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme Inc.", "Globex") });
    await run({ fetchText, config: { sources: ["workremotely"], limit: 0 } });
    const claude = fakeClaude();

    const result = await run({
      claude,
      config: { sources: [], limit: 5 },
      watchlist: [{ name: "ACME", ats: "ashby", slug: "acme" }],
    });

    assert.deepEqual(claude.keys(), ["globex"]);
    assert.equal(result.waiting, 0);
    assert.equal(statusOf("acme"), "pending");

    const limited = await run({
      claude: fakeClaude(),
      config: { sources: [], limit: 0 },
      watchlist: [{ name: "Globex", ats: "ashby", slug: "globex" }],
    });
    assert.equal(limited.waiting, 1, "off the watchlist again, acme waits");
  });

  test("a blocked company found again is not verified again and its board is not read", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("Acme") });
    const claude = fakeClaude({ acme: product({ kind: "intermediary" }) });
    const boards = fakeBoards();
    const options = {
      fetchText,
      claude,
      boards,
      config: { sources: ["workremotely" as const], limit: 5 },
    };

    await run(options);
    const second = await run(options);

    assert.deepEqual(claude.keys(), ["acme"]);
    assert.deepEqual(boards.read, []);
    assert.equal(statusOf("acme"), "blocked");
    assert.equal(second.new, 0);
    assert.deepEqual(second.outcomes.blocked, []);
  });

  test("at most limit companies are verified, the rest wait without a failure", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("A1", "B2", "C3", "D4", "E5") });
    const claude = fakeClaude();
    const options = { fetchText, claude, config: { sources: ["workremotely" as const], limit: 2 } };

    const first = await run(options);
    assert.deepEqual(claude.keys(), ["a1", "b2"]);
    assert.equal(first.verified, 2);
    assert.equal(first.waiting, 3);
    assert.deepEqual(first.failures, []);

    const second = await run(options);
    assert.deepEqual(claude.keys(), ["a1", "b2", "c3", "d4"]);
    assert.equal(second.waiting, 1);
  });

  test("a failed verification counts toward the limit and is not waiting", async () => {
    const { fetchText } = sourceFetch({ [WR]: wrJobs("A1", "B2", "C3") });
    const claude = fakeClaude({ a1: { kind: "agency" } });

    const result = await run({
      fetchText,
      claude,
      config: { sources: ["workremotely"], limit: 2 },
    });

    assert.equal(claude.calls.length, 2);
    assert.equal(result.verified, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(result.waiting, 1);
  });

  test("limit 0 calls nothing; every unverified company waits", async () => {
    const claude = fakeClaude();
    const boards = fakeBoards();

    const result = await run({ claude, boards, config: { limit: 0 } });

    assert.equal(claude.calls.length, 0);
    assert.deepEqual(boards.read, []);
    assert.equal(result.verified, 0);
    assert.equal(result.waiting, 10);
  });

  test("with no source enabled, pending companies are still verified within the limit", async () => {
    await run({ config: { sources: ["justjoinit"], limit: 0 } });
    const claude = fakeClaude();

    const result = await run({ claude, config: { sources: [], limit: 2 } });

    assert.equal(claude.calls.length, 2);
    assert.equal(result.waiting, 1);
  });

  test("runs verification calls in batches of four, then checks boards and writes each batch one at a time in input order", async () => {
    const names = ["A1", "B2", "C3", "D4", "E5", "F6"];
    const { fetchText } = sourceFetch({ [WR]: wrJobs(...names) });
    const answers: Record<string, unknown> = {
      a1: product({ ats: "lever", atsSlug: "a1" }),
      b2: product({ kind: "intermediary", reason: "Staffing agency." }),
      c3: product({ ats: "ashby", atsSlug: "c3" }),
      d4: { kind: "agency" },
      e5: product({ ats: "workable", atsSlug: "e5" }),
      f6: product({ ats: "greenhouse", atsSlug: "f6" }),
    };
    const events: string[] = [];
    let writtenBeforeFifthCall: unknown[][] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    // Later calls answer sooner, so the calls end out of input order.
    const runClaude: RunClaude = async (prompt, { parse }) => {
      const key = /Recording: verify\/(\S+)$/.exec(prompt)?.[1] ?? "";
      events.push(`call ${key}`);
      if (key === "e5") writtenBeforeFifthCall = rows().map((row) => [row.name, row.status]);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await ticks(10 - names.findIndex((name) => name.toLowerCase() === key));
      inFlight--;
      try {
        return parse(answers[key]);
      } catch (error) {
        throw new ClaudeError(String(error), { cause: error });
      }
    };
    let boardsInFlight = 0;
    let maxBoardsInFlight = 0;
    const readBoard = async (entry: WatchlistEntry): Promise<Offer[]> => {
      events.push(`board ${entry.slug}`);
      boardsInFlight++;
      maxBoardsInFlight = Math.max(maxBoardsInFlight, boardsInFlight);
      await ticks(2);
      boardsInFlight--;
      if (entry.slug === "f6") throw new FetchError("HTTP 404", { status: 404 });
      return [];
    };

    const result = await discover({
      db,
      fetchText,
      runClaude,
      readBoard,
      config: { sources: ["workremotely"], limit: 6 },
      watchlist: [],
      country: COUNTRY,
      now,
      stderr: (text) => events.push(text),
    });

    assert.ok(maxInFlight > 1 && maxInFlight <= 4, `max in flight ${String(maxInFlight)}`);
    assert.equal(maxBoardsInFlight, 1);
    assert.deepEqual(
      events.filter((event) => event.startsWith("board")),
      ["board a1", "board c3", "board e5", "board f6"],
    );
    // Batches of four: the first batch's boards are read and its results written before the
    // fifth call starts, and no board read overlaps a call.
    assert.ok(events.indexOf("board a1") > events.indexOf("call d4"));
    assert.ok(events.indexOf("board c3") < events.indexOf("call e5"));
    assert.ok(events.indexOf("board e5") > events.indexOf("call f6"));
    assert.deepEqual(writtenBeforeFifthCall, [
      ["A1", "watched"],
      ["B2", "blocked"],
      ["C3", "watched"],
      ["D4", "pending"],
      ["E5", "pending"],
      ["F6", "pending"],
    ]);
    assert.ok(
      events.indexOf(
        "Quick verification of D4 failed: " + String(result.failures[0]?.reason) + "\n",
      ) < events.indexOf("call e5"),
      "the first batch's failure line comes before the fifth call",
    );
    assert.deepEqual(
      events.filter((event) => event.startsWith("Verifying")),
      names.map((name, index) => `Verifying [${name}] (${String(index + 1)}/6)...\n`),
    );
    assert.deepEqual(
      events.filter((event) => event.startsWith("Quick")),
      [`Quick verification of D4 failed: ${String(result.failures[0]?.reason)}\n`],
    );
    assert.deepEqual(result.outcomes, {
      watched: [
        { name: "A1", ats: "lever", slug: "a1" },
        { name: "C3", ats: "ashby", slug: "c3" },
        { name: "E5", ats: "workable", slug: "e5" },
      ],
      manual: [
        {
          name: "F6",
          careersUrl: "https://careers.example/jobs",
          reason: 'Greenhouse board "f6" not found (HTTP 404).',
        },
      ],
      blocked: [{ name: "B2", reason: "Staffing agency." }],
      notEligible: [],
    });
    assert.equal(result.verified, 5);
    assert.deepEqual(
      result.failures.map((failure) => [failure.kind, failure.name]),
      [["verification", "D4"]],
    );
    assert.deepEqual(
      rows().map((row) => [row.name, row.status, row.verify_failures]),
      [
        ["A1", "watched", 0],
        ["B2", "blocked", 0],
        ["C3", "watched", 0],
        ["D4", "pending", 1],
        ["E5", "watched", 0],
        ["F6", "manual", 0],
      ],
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT name FROM discovered_companies WHERE verified_at IS NOT NULL ORDER BY verified_at",
        )
        .all()
        .map((row) => row.name),
      ["A1", "B2", "C3", "E5", "F6"],
      "results are written in input order",
    );
  });
});
