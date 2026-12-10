import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync as Sqlite } from "node:sqlite";
import type { Offer } from "../src/ats/types.ts";
import type { RunClaude } from "../src/claude.ts";
import type { FilterResult } from "../src/filter.ts";
import { startDashboard } from "../src/dashboard/server.ts";
import type { Dashboard } from "../src/dashboard/server.ts";
import {
  enqueueResearch,
  finishScan,
  openDb,
  openExistingDb,
  recordResearchFailure,
  startScan,
  storeDossier,
  upsertCompany,
  upsertOffer,
  upsertScore,
} from "../src/db.ts";
import type { Findings } from "../src/prompts/research.ts";
import { sectionsFor } from "../src/sections.ts";
import type { Score } from "../src/prompts/score.ts";
import { loadScoreConfig } from "../src/score.ts";

const scoreConfig = loadScoreConfig(path.join(import.meta.dirname, "fixtures", "score.json"));

/** Every rating `rating`, each reason naming its criterion; `disqualifiers` by name. */
function score(rating: number, disqualifiers: Score["disqualifiers"] = []): Score {
  const entry = (reason: string) => ({ rating, reason });
  return {
    ratings: {
      stack: entry("Stack reason."),
      salary: entry("Salary reason."),
      stability: entry("Stability reason."),
      remote_culture: entry("Remote reason."),
    },
    disqualifiers,
  };
}

/** The fixed sections for Spain and one extra section. */
const SECTIONS = sectionsFor({ code: "ES", name: "Spain" }, [
  {
    key: "engineering_practices",
    heading: "Engineering practices",
    description: "how code review, testing and releases are done",
  },
]);

let dir: string;
let dashboard: Dashboard | undefined;
let readDb: DatabaseSync | undefined;
let stderrLog: string[];

/** The dashboard's injected clock; a test may move it. */
let clock: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
  stderrLog = [];
  clock = "2026-12-04T10:00:00.000Z";
});

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
  readDb?.close();
  readDb = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function offer(atsId: string, title: string, extra: Partial<Offer> = {}): Offer {
  return {
    ats: "ashby",
    atsId,
    title,
    department: null,
    team: null,
    employmentType: null,
    workplaceType: null,
    isRemote: true,
    locations: ["Remote - Europe"],
    url: `https://jobs.ashbyhq.com/acme/${atsId}`,
    publishedAt: null,
    compensation: null,
    description: "First paragraph.\n\nSecond paragraph.",
    ...extra,
  };
}

const PASS: FilterResult = { verdict: "pass", reasons: [] };
const OLD = "2026-12-01T09:00:00.000Z";
const SCAN = "2026-12-03T09:00:00.000Z";
const AFTER = "2026-12-03T09:00:05.000Z";

/** Seeds n8n (old open, gone, new open) and Resend (one open), then serves it on port 0. */
async function serve(
  seed: (db: DatabaseSync) => void = () => undefined,
): Promise<{ base: string; port: number }> {
  const db = openDb(dir);
  const n8n = upsertCompany(db, { name: "n8n", ats: "ashby", slug: "n8n" }, OLD);
  const resend = upsertCompany(db, { name: "Resend", ats: "ashby", slug: "resend" }, OLD);
  upsertOffer(db, n8n, offer("1", "Old Backend Engineer"), OLD, PASS);
  upsertOffer(db, n8n, offer("2", "Gone Designer"), OLD, PASS);
  db.prepare("UPDATE offers SET gone_at = ? WHERE ats_id = '2'").run(OLD);
  const scanId = startScan(db, SCAN, false);
  upsertOffer(db, n8n, offer("3", "Fresh Support Engineer"), AFTER, PASS);
  upsertOffer(db, resend, offer("4", "Resend Backend Engineer"), AFTER, PASS);
  finishScan(db, scanId, AFTER, 0);
  seed(db);
  db.close();

  readDb = openExistingDb(dir);
  dashboard = await startDashboard({
    db: readDb,
    port: 0,
    scoreConfig,
    sections: SECTIONS,
    stderr: (t) => stderrLog.push(t),
    now: () => clock,
  });
  return { base: dashboard.url.replace(/\/$/, ""), port: dashboard.port };
}

function idOf(title: string): number {
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT id FROM offers WHERE title = ?").get(title)?.id);
  } finally {
    db.close();
  }
}

/** `fetch` cannot set Host, so these requests go through node:http. */
function rawGet(
  port: number,
  host: string,
  pathname = "/",
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers = { Host: host };
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "GET", headers, setHost: false },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const CSP =
  "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

test("binds 127.0.0.1 and exposes url and port", async () => {
  const { base, port } = await serve();

  assert.equal(base, `http://127.0.0.1:${String(port)}`);
  assert.ok(port > 0);
  assert.equal(dashboard?.address, "127.0.0.1");
});

test("GET / lists open offers, marks new ones and hides gone ones", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/`);
  const html = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(html, /Old Backend Engineer/);
  assert.match(html, /Fresh Support Engineer/);
  assert.match(html, /Resend Backend Engineer/);
  assert.doesNotMatch(html, /Gone Designer/);
  assert.match(html, /3 offers shown, 2 new/);
});

test("GET /?gone=1 shows gone offers", async () => {
  const { base } = await serve();

  const html = await (await fetch(`${base}/?gone=1`)).text();

  assert.match(html, /Gone Designer/);
});

test("company and q filters narrow the list", async () => {
  const { base } = await serve();
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  const resendId = Number(db.prepare("SELECT id FROM companies WHERE name = 'Resend'").get()?.id);
  db.close();

  const byCompany = await (await fetch(`${base}/?company=${String(resendId)}`)).text();
  assert.match(byCompany, /Resend Backend Engineer/);
  assert.doesNotMatch(byCompany, /Fresh Support Engineer/);

  const byText = await (await fetch(`${base}/?q=BACKEND`)).text();
  assert.match(byText, /Old Backend Engineer/);
  assert.match(byText, /Resend Backend Engineer/);
  assert.doesNotMatch(byText, /Fresh Support Engineer/);
});

test("GET /offers/<id> shows the offer; an unknown id gives offer_not_found", async () => {
  const { base } = await serve();

  const ok = await fetch(`${base}/offers/${String(idOf("Fresh Support Engineer"))}`);
  const html = await ok.text();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(html, /Fresh Support Engineer/);
  assert.match(html, /Second paragraph\./);

  const missing = await fetch(`${base}/offers/999999`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("content-type"), "application/json; charset=utf-8");
  const body = (await missing.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "offer_not_found");
  assert.equal(typeof body.error.message, "string");
});

/** Scores Old Backend Engineer 60, Resend Backend Engineer 100 (travel) and Fresh 80. */
function seedScores(db: DatabaseSync): void {
  const id = (title: string) =>
    Number(db.prepare("SELECT id FROM offers WHERE title = ?").get(title)?.id);
  const meta = { inputHash: "h", model: "sonnet", scoredAt: AFTER };
  upsertScore(db, id("Old Backend Engineer"), score(3), meta);
  upsertScore(db, id("Fresh Support Engineer"), score(4), meta);
  const travel = [{ name: "travel" as const, reason: "Frequent client visits." }];
  upsertScore(db, id("Resend Backend Engineer"), score(5, travel), meta);
}

const order = (html: string, titles: string[]) =>
  titles.filter((title) => html.includes(title)).sort((a, b) => html.indexOf(a) - html.indexOf(b));

test("GET / sorts by weighted score and hides disqualified offers", async () => {
  const { base } = await serve(seedScores);

  const html = await (await fetch(`${base}/`)).text();

  assert.deepEqual(
    order(html, ["Old Backend Engineer", "Fresh Support Engineer", "Resend Backend Engineer"]),
    ["Fresh Support Engineer", "Old Backend Engineer"],
  );
  assert.match(html, /<td class="c-score score-high" data-label="Score">80<\/td>/);
  assert.match(html, /2 offers shown/);
});

test("GET /?disqualified=1 lists disqualified offers, marked", async () => {
  const { base } = await serve(seedScores);

  const html = await (await fetch(`${base}/?disqualified=1`)).text();

  assert.deepEqual(
    order(html, ["Old Backend Engineer", "Fresh Support Engineer", "Resend Backend Engineer"]),
    ["Resend Backend Engineer", "Fresh Support Engineer", "Old Backend Engineer"],
  );
  assert.match(html, /disqualified: travel/);
});

test("GET / lists an offer scored with other criteria after the scored offers", async () => {
  const { base } = await serve((db) => {
    const id = (title: string) =>
      Number(db.prepare("SELECT id FROM offers WHERE title = ?").get(title)?.id);
    const meta = { inputHash: "h", model: "sonnet", scoredAt: AFTER };
    upsertScore(db, id("Old Backend Engineer"), score(3), meta);
    upsertScore(db, id("Fresh Support Engineer"), score(1), meta);
    // Rated 5 on every criterion, so 100 if it counted, but lacking remote_culture.
    const ratings = Object.entries(score(5).ratings).filter(([key]) => key !== "remote_culture");
    const other = Object.fromEntries([
      ...ratings,
      ["product_interest", { rating: 5, reason: "R." }],
    ]);
    upsertScore(db, id("Resend Backend Engineer"), { ratings: other, disqualifiers: [] }, meta);
  });

  const html = await (await fetch(`${base}/`)).text();

  assert.deepEqual(
    order(html, ["Old Backend Engineer", "Fresh Support Engineer", "Resend Backend Engineer"]),
    ["Old Backend Engineer", "Fresh Support Engineer", "Resend Backend Engineer"],
  );
  assert.match(html, /3 offers shown/);
});

test("GET /?disqualified=yes gives 400 invalid_disqualified", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/?disqualified=yes`);
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: { code: string } };
  assert.equal(body.error.code, "invalid_disqualified");
});

test("GET /offers/<id> shows the score with criteria and disqualifiers", async () => {
  const { base } = await serve(seedScores);

  const html = await (
    await fetch(`${base}/offers/${String(idOf("Resend Backend Engineer"))}`)
  ).text();

  assert.match(html, /Weighted score: 100/);
  assert.equal(html.match(/<tr class="criterion">/g)?.length, 4);
  assert.match(html, /<td>stack<\/td>\s*<td>5<\/td>\s*<td>35<\/td>/);
  assert.match(html, /Stack reason\./);
  assert.match(html, /<strong>travel<\/strong>: Frequent client visits\./);
});

test("GET /style.css serves the stylesheet file with the security headers and no external resource", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/style.css`);
  const body = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(res.headers.get("content-security-policy"), CSP);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(
    body,
    fs.readFileSync(path.join(import.meta.dirname, "..", "src", "dashboard", "style.css"), "utf8"),
  );
  assert.match(body, /color-scheme: dark/);
  assert.doesNotMatch(body, /@import/);
  assert.doesNotMatch(body, /https?:/);
});

test("GET /style.css with a foreign Host gives 403 forbidden_host", async () => {
  const { port } = await serve();

  const res = await rawGet(port, `evil.example:${String(port)}`, "/style.css");

  assert.equal(res.status, 403);
  assert.equal((JSON.parse(res.body) as { error: { code: string } }).error.code, "forbidden_host");
  assert.doesNotMatch(res.body, /color-scheme/);
});

test("POST /style.css gives 405 with Allow: GET", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/style.css`, { method: "POST", body: "x=1" });

  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");
  assert.equal(
    ((await res.json()) as { error: { code: string } }).error.code,
    "method_not_allowed",
  );
});

test("unknown paths give 404 not_found", async () => {
  const { base } = await serve();

  for (const p of ["/offers/abc", "/offers/0", "/offers/1/x", "/index.html", "/nope"]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 404, p);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, "not_found", p);
  }
});

test("every response carries the security headers", async () => {
  const { base } = await serve();

  for (const p of ["/", "/style.css", "/nope", "/?company=abc"]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.headers.get("content-security-policy"), CSP, p);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
    assert.equal(res.headers.get("referrer-policy"), "same-origin", p);
    assert.equal(res.headers.get("cache-control"), "no-store", p);
  }
});

test("non-GET methods give 405 with Allow: GET", async () => {
  const { base } = await serve();

  const post = await fetch(`${base}/`, { method: "POST", body: "x=1" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
  assert.equal(post.headers.get("content-security-policy"), CSP);
  const body = (await post.json()) as { error: { code: string } };
  assert.equal(body.error.code, "method_not_allowed");

  assert.equal((await fetch(`${base}/offers/1`, { method: "PUT", body: "x" })).status, 405);
  const head = await fetch(`${base}/`, { method: "HEAD" });
  assert.equal(head.status, 405);
  assert.equal(head.headers.get("allow"), "GET");
});

test("a foreign Host gets 403 forbidden_host and no offer data", async () => {
  const { port } = await serve();

  for (const host of [
    `evil.example:${String(port)}`,
    `127.0.0.1:${String(port + 1)}`,
    "localhost",
  ]) {
    const res = await rawGet(port, host);
    assert.equal(res.status, 403, host);
    assert.equal(res.headers["content-security-policy"], CSP);
    assert.doesNotMatch(res.body, /Backend Engineer/);
    const body = JSON.parse(res.body) as { error: { code: string } };
    assert.equal(body.error.code, "forbidden_host");
  }

  const ok = await rawGet(port, `localhost:${String(port)}`);
  assert.equal(ok.status, 200);
  assert.match(ok.body, /Fresh Support Engineer/);
});

test("a request without Host (HTTP/1.0) gets 403 forbidden_host", async () => {
  const { port } = await serve();

  const response = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write("GET / HTTP/1.0\r\n\r\n"));
    socket.on("data", (chunk: string) => (data += chunk));
    socket.on("end", () => {
      resolve(data);
    });
    socket.on("error", reject);
  });

  assert.match(response, /^HTTP\/1\.1 403 /);
  assert.match(response, /"code":"forbidden_host"/);
  assert.doesNotMatch(response, /Fresh Support Engineer/);
});

test("the Host check runs before the method check", async () => {
  const { port } = await serve();

  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/", method: "POST", headers: { Host: "evil.example" } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });

  assert.equal(status, 403);
});

test("query errors give 400 with the JSON error shape", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/?company=abc`);

  assert.equal(res.status, 400);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  const body = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "invalid_company");
  assert.equal(typeof body.error.message, "string");
});

test("a failing read gives a generic 500, logs the reason and keeps serving", async () => {
  const { base } = await serve();
  const writer = new Sqlite(path.join(dir, "jobs.db"));
  writer.exec("DROP TABLE offers");
  writer.close();

  const res = await fetch(`${base}/`);
  const text = await res.text();

  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-security-policy"), CSP);
  const body = JSON.parse(text) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "internal_error");
  assert.doesNotMatch(text, /offers|SQL|no such table|\//i);
  assert.match(stderrLog.join(""), /no such table: offers/);

  assert.equal((await fetch(`${base}/style.css`)).status, 200);
});

test("close stops accepting connections", async () => {
  const { base } = await serve();
  const stopping = dashboard?.close();
  dashboard = undefined;
  await stopping;

  await assert.rejects(fetch(`${base}/`));
});

// Company pages and research status.

function companyIdOf(name: string): number {
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT id FROM companies WHERE name = ?").get(name)?.id);
  } finally {
    db.close();
  }
}

const jobsDb = () => fs.readFileSync(path.join(dir, "jobs.db"));

/** Stores a dossier for n8n with three funding claims and two pros and two cons. */
function seedDossier(db: DatabaseSync): void {
  const id = Number(db.prepare("SELECT id FROM companies WHERE name = 'n8n'").get()?.id);
  const sections: Findings["sections"] = Object.fromEntries(SECTIONS.map(({ key }) => [key, []]));
  sections.funding_revenue = [
    { text: "Raised a Series B in 2025.", sources: ["https://news.example/b"] },
    {
      text: "Revenue doubled in 2025.",
      sources: ["https://news.example/b", "https://blog.example/r"],
    },
    { text: "Profitable since 2026.", sources: ["https://blog.example/p"] },
  ];
  storeDossier(db, id, {
    file: "ashby-n8n.md",
    findings: { summary: "Workflow automation company.", website: "https://n8n.io", sections },
    findingsHash: "fh",
    findingsAt: "2026-12-03T10:00:00.000Z",
    prosCons: {
      pros: ["Real ML work.", "Async culture."],
      cons: ["Salary below target.", "Small team."],
    },
    prosConsHash: "ph",
    prosConsAt: "2026-12-03T10:05:00.000Z",
    model: "opus",
  });
}

/** Queues Resend; its research failed once on a timeout. */
function seedQueued(db: DatabaseSync): void {
  const id = Number(db.prepare("SELECT id FROM companies WHERE name = 'Resend'").get()?.id);
  enqueueResearch(db, id, "offer", "2026-12-03T10:00:00.000Z");
  recordResearchFailure(db, id, "claude -p timed out after 600000 ms", "2026-12-03T10:10:00.000Z");
}

test("GET /companies/<id> of a researched company shows its offers and dossier; the database is unchanged", async () => {
  const { base } = await serve(seedDossier);
  const before = jobsDb();

  const res = await fetch(`${base}/companies/${String(companyIdOf("n8n"))}`);
  const html = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("content-security-policy"), CSP);
  assert.ok(html.includes(`<a href="/offers/${String(idOf("Old Backend Engineer"))}">`));
  assert.ok(html.includes(`<a href="/offers/${String(idOf("Fresh Support Engineer"))}">`));
  assert.ok(!html.includes("Gone Designer"));
  assert.ok(html.includes("Workflow automation company."));
  for (const { heading } of SECTIONS) {
    assert.ok(html.includes(`<h3>${heading}</h3>`), heading);
  }
  assert.ok(html.includes("<h3>Hiring from Spain</h3>"));
  assert.ok(html.includes("<h3>Engineering practices</h3>"));
  assert.ok(html.includes("<li>Raised a Series B in 2025. [1]</li>"));
  assert.ok(html.includes("<li>Revenue doubled in 2025. [1][2]</li>"));
  assert.ok(html.includes("<li>Profitable since 2026. [3]</li>"));
  assert.ok(html.includes('<a href="https://blog.example/p" rel="noopener noreferrer">'));
  assert.match(
    html,
    /<h3>Pros and cons for you<\/h3>[\s\S]*Real ML work\.[\s\S]*Async culture\.[\s\S]*Salary below target\.[\s\S]*Small team\./,
  );
  assert.deepEqual(jobsDb(), before);
});

test("GET /companies/<id> of a queued company shows its date, attempts and reason", async () => {
  const { base } = await serve(seedQueued);

  const html = await (await fetch(`${base}/companies/${String(companyIdOf("Resend"))}`)).text();

  assert.ok(html.includes("Queued since 2026-12-03, 1 failed attempt."));
  assert.ok(html.includes("Last failure: claude -p timed out after 600000 ms"));
});

test("GET /companies/<id> on a database migrated from before research says not researched and changes nothing", async () => {
  const { base } = await serve((db) => {
    db.exec("DROP TABLE discovered_companies");
    db.exec("DROP TABLE offer_tracking");
    db.exec("DROP TABLE research_queue");
    db.exec("DROP TABLE dossiers");
    db.exec("PRAGMA user_version = 3");
  });
  const before = jobsDb();

  const company = await fetch(`${base}/companies/${String(companyIdOf("n8n"))}`);
  assert.equal(company.status, 200);
  assert.ok((await company.text()).includes("Not researched."));
  const offerHtml = await (
    await fetch(`${base}/offers/${String(idOf("Old Backend Engineer"))}`)
  ).text();
  assert.ok(offerHtml.includes("<dd>Not researched</dd>"));
  assert.deepEqual(jobsDb(), before);
});

test("GET /companies/999999 gives company_not_found; a non-id gives not_found", async () => {
  const { base } = await serve();

  const missing = await fetch(`${base}/companies/999999`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("content-type"), "application/json; charset=utf-8");
  const body = (await missing.json()) as { error: { code: string } };
  assert.equal(body.error.code, "company_not_found");

  for (const p of ["/companies/abc", "/companies/0", "/companies/1/x", "/companies/"]) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 404, p);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "not_found", p);
  }
});

test("the offer page links to its company with the research status", async () => {
  const { base } = await serve((db) => {
    seedDossier(db);
    seedQueued(db);
  });

  const researched = await (
    await fetch(`${base}/offers/${String(idOf("Old Backend Engineer"))}`)
  ).text();
  assert.ok(researched.includes(`<a href="/companies/${String(companyIdOf("n8n"))}">n8n</a>`));
  assert.ok(researched.includes("<dd>Researched on 2026-12-03</dd>"));

  const queued = await (
    await fetch(`${base}/offers/${String(idOf("Resend Backend Engineer"))}`)
  ).text();
  assert.ok(queued.includes(`<a href="/companies/${String(companyIdOf("Resend"))}">Resend</a>`));
  assert.ok(queued.includes("<dd>Queued for research since 2026-12-03</dd>"));
});

// Writes: status and note, research requests, and the checks in front of them.

const FORM = "application/x-www-form-urlencoded";

interface Answer {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

/**
 * A request through node:http, so Host, Origin and the body framing are under the test's control.
 * Defaults: `POST`, `Host` and `Origin` of the dashboard, a form content type. `origin: null` and
 * `contentType: null` leave the header out; `chunked` sends the body without `Content-Length`.
 */
function send(
  port: number,
  pathname: string,
  options: {
    method?: string;
    host?: string;
    origin?: string | null;
    contentType?: string | null;
    body?: string;
    chunked?: boolean;
  } = {},
): Promise<Answer> {
  const self = `127.0.0.1:${String(port)}`;
  const body = Buffer.from(options.body ?? "");
  const headers: Record<string, string> = { Host: options.host ?? self };
  const origin = options.origin === undefined ? `http://${self}` : options.origin;
  if (origin !== null) headers.Origin = origin;
  const contentType = options.contentType === undefined ? FORM : options.contentType;
  if (contentType !== null) headers["Content-Type"] = contentType;
  if (options.chunked !== true) headers["Content-Length"] = String(body.length);
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: options.method ?? "POST",
        headers,
        setHost: false,
      },
      (res) => {
        answered = true;
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers });
        });
      },
    );
    // A server that answers early may close the connection while the body is still being sent.
    req.on("error", (error) => {
      if (!answered) reject(error);
    });
    if (options.chunked === true) {
      const half = Math.floor(body.length / 2);
      req.write(body.subarray(0, half));
      req.end(body.subarray(half));
    } else {
      req.end(body);
    }
  });
}

function errorCode(answer: Answer): string {
  return (JSON.parse(answer.body) as { error: { code: string } }).error.code;
}

/** The token from the hidden field of the page at `pathname`. */
async function tokenFrom(base: string, pathname: string): Promise<string> {
  const html = await (await fetch(`${base}${pathname}`)).text();
  const token = /<input type="hidden" name="token" value="([^"]+)">/.exec(html)?.[1];
  assert.ok(token, `no token on ${pathname}`);
  return token;
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

/** The stored tracking row of the offer, or undefined when the user never saved it. */
function trackingOf(offerId: number): Record<string, unknown> | undefined {
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT status, note, updated_at FROM offer_tracking WHERE offer_id = ?")
      .get(offerId);
    return row === undefined ? undefined : { ...row };
  } finally {
    db.close();
  }
}

function queueRows(): Record<string, unknown>[] {
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  try {
    return db
      .prepare("SELECT * FROM research_queue ORDER BY company_id")
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** Every row of every table, to compare before and after. */
function allRows(): Record<string, unknown[]> {
  const db = new Sqlite(path.join(dir, "jobs.db"), { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    return Object.fromEntries(
      tables.map((table) => [
        table,
        db
          .prepare(`SELECT * FROM "${table}" ORDER BY rowid`)
          .all()
          .map((row) => ({ ...row })),
      ]),
    );
  } finally {
    db.close();
  }
}

/** Serves the seeded database and saves `interesting` with a note for Fresh Support Engineer. */
async function serveTracked(): Promise<{
  base: string;
  port: number;
  id: number;
  token: string;
  stored: Record<string, unknown> | undefined;
}> {
  const { base, port } = await serve();
  const id = idOf("Fresh Support Engineer");
  const token = await tokenFrom(base, `/offers/${String(id)}`);
  const saved = await send(port, `/offers/${String(id)}/tracking`, {
    body: form({ token, status: "interesting", note: "Before." }),
  });
  assert.equal(saved.status, 303);
  const stored = trackingOf(id);
  assert.deepEqual(stored, {
    status: "interesting",
    note: "Before.",
    updated_at: "2026-12-04T10:00:00.000Z",
  });
  return { base, port, id, token, stored };
}

test("each route accepts one method and names it in Allow; the route is checked first", async () => {
  const { port } = await serve();
  const offerId = String(idOf("Fresh Support Engineer"));
  const companyId = String(companyIdOf("n8n"));
  const expect = async (method: string, pathname: string, allow: string) => {
    const answer = await send(port, pathname, { method, body: "x=1" });
    assert.equal(answer.status, 405, `${method} ${pathname}`);
    assert.equal(answer.headers.allow, allow, `${method} ${pathname}`);
    assert.equal(errorCode(answer), "method_not_allowed");
  };

  await expect("POST", "/", "GET");
  await expect("POST", `/offers/${offerId}`, "GET");
  await expect("DELETE", `/offers/${offerId}`, "GET");
  await expect("GET", `/offers/${offerId}/tracking`, "POST");
  await expect("PUT", `/offers/${offerId}/tracking`, "POST");
  await expect("GET", `/companies/${companyId}/research`, "POST");
  await expect("PUT", `/companies/${companyId}/research`, "POST");

  const unknown = await send(port, "/nope", { body: "x=1" });
  assert.equal(unknown.status, 404);
  assert.equal(errorCode(unknown), "not_found");
  assert.equal(trackingOf(Number(offerId)), undefined);
  assert.deepEqual(queueRows(), []);
});

test("a write with a foreign Host is refused with forbidden_host and stores nothing", async () => {
  const { base, port } = await serve();
  const id = idOf("Fresh Support Engineer");
  const token = await tokenFrom(base, `/offers/${String(id)}`);

  const answer = await send(port, `/offers/${String(id)}/tracking`, {
    host: `evil.example:${String(port)}`,
    body: form({ token, status: "applied", note: "" }),
  });

  assert.equal(answer.status, 403);
  assert.equal(errorCode(answer), "forbidden_host");
  assert.equal(trackingOf(id), undefined);
});

test("every answer, 200 to 415, carries the security headers", async () => {
  const { port, id, token } = await serveTracked();
  const tracking = `/offers/${String(id)}/tracking`;
  const answers: [string, Answer][] = [
    ["200", await send(port, "/", { method: "GET" })],
    ["303", await send(port, tracking, { body: form({ token, status: "new", note: "" }) })],
    ["400", await send(port, tracking, { body: form({ token, status: "done", note: "" }) })],
    ["403", await send(port, tracking, { origin: null, body: "" })],
    ["404", await send(port, "/nope", { method: "GET" })],
    ["405", await send(port, tracking, { method: "GET" })],
    ["413", await send(port, tracking, { body: "a".repeat(65_537) })],
    ["415", await send(port, tracking, { contentType: "text/plain", body: "" })],
  ];

  for (const [status, answer] of answers) {
    assert.equal(String(answer.status), status);
    assert.equal(answer.headers["content-security-policy"], CSP, status);
    assert.equal(answer.headers["x-content-type-options"], "nosniff", status);
    assert.equal(answer.headers["referrer-policy"], "same-origin", status);
    assert.equal(answer.headers["cache-control"], "no-store", status);
  }
});

test("a write without the dashboard's exact Origin is refused with forbidden_origin", async () => {
  const { port, id, token, stored } = await serveTracked();
  const body = form({ token, status: "applied", note: "After." });

  for (const origin of [
    null,
    "null",
    "https://evil.example",
    `http://127.0.0.1:${String(port + 1)}`,
    `https://127.0.0.1:${String(port)}`,
    `http://127.0.0.1:${String(port)}/`,
  ]) {
    const answer = await send(port, `/offers/${String(id)}/tracking`, { origin, body });
    assert.equal(answer.status, 403, String(origin));
    assert.equal(errorCode(answer), "forbidden_origin", String(origin));
    // Refused before the body is read, so the connection closes after the answer.
    assert.equal(answer.headers.connection, "close", String(origin));
  }
  assert.deepEqual(trackingOf(id), stored);

  const viaLocalhost = await send(port, `/offers/${String(id)}/tracking`, {
    host: `localhost:${String(port)}`,
    origin: `http://localhost:${String(port)}`,
    body,
  });
  assert.equal(viaLocalhost.status, 303);
});

test("a write that is not form-urlencoded is refused with 415", async () => {
  const { port, id, token, stored } = await serveTracked();
  const fields = { token, status: "applied", note: "After." };

  for (const [contentType, body] of [
    ["application/json", JSON.stringify(fields)],
    ["text/plain", form(fields)],
    [
      "multipart/form-data; boundary=x",
      `--x\r\nContent-Disposition: form-data; name="token"\r\n\r\n${token}\r\n--x--\r\n`,
    ],
    [null, form(fields)],
  ] as const) {
    const answer = await send(port, `/offers/${String(id)}/tracking`, { contentType, body });
    assert.equal(answer.status, 415, String(contentType));
    assert.equal(errorCode(answer), "unsupported_media_type", String(contentType));
    // Refused before the body is read, so the connection closes after the answer.
    assert.equal(answer.headers.connection, "close", String(contentType));
  }
  assert.deepEqual(trackingOf(id), stored);

  const withCharset = await send(port, `/offers/${String(id)}/tracking`, {
    contentType: "application/x-www-form-urlencoded; charset=UTF-8",
    body: form(fields),
  });
  assert.equal(withCharset.status, 303);
});

test("a body over 65536 bytes is refused with 413, with or without Content-Length", async () => {
  const { port, id, token, stored } = await serveTracked();
  const prefix = form({ token, status: "applied", note: "" });
  const sized = (bytes: number) => prefix + "a".repeat(bytes - prefix.length);

  for (const chunked of [false, true]) {
    const answer = await send(port, `/offers/${String(id)}/tracking`, {
      body: sized(65_537),
      chunked,
    });
    assert.equal(answer.status, 413, `chunked: ${String(chunked)}`);
    assert.equal(errorCode(answer), "body_too_large");
    assert.equal(answer.headers.connection, "close");
  }
  assert.deepEqual(trackingOf(id), stored);

  // 65536 bytes is read in full: the note is then too long, which is a field error.
  for (const chunked of [false, true]) {
    const answer = await send(port, `/offers/${String(id)}/tracking`, {
      body: sized(65_536),
      chunked,
    });
    assert.equal(answer.status, 400, `chunked: ${String(chunked)}`);
    assert.equal(errorCode(answer), "invalid_note");
  }
});

test(
  "a Content-Length over 65536 is refused before the body is read",
  { timeout: 10_000 },
  async () => {
    const { port } = await serve();
    const id = String(idOf("Fresh Support Engineer"));

    // The body is never sent: only a refusal based on the header can answer.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: `/offers/${id}/tracking`,
          method: "POST",
          headers: {
            Origin: `http://127.0.0.1:${String(port)}`,
            "Content-Type": FORM,
            "Content-Length": "65537",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });

    assert.equal(status, 413);
  },
);

test("a client that hangs up mid-body is not logged as a dashboard error", async () => {
  const { port, id, stored } = await serveTracked();

  // Headers and half the declared body, then the client ends the connection.
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("connect", () => {
      socket.end(
        `POST /offers/${String(id)}/tracking HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${String(port)}\r\n` +
          `Origin: http://127.0.0.1:${String(port)}\r\n` +
          `Content-Type: ${FORM}\r\n` +
          "Content-Length: 100\r\n\r\n" +
          "status=applied",
      );
    });
    socket.resume();
    socket.on("close", () => {
      resolve();
    });
    socket.on("error", reject);
  });
  await dashboard?.close();
  dashboard = undefined;
  // Let the server's abort handling run to its end before looking at the log.
  for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);

  assert.equal(stderrLog.join(""), "");
  assert.deepEqual(trackingOf(id), stored);
});

test("a missing, wrong or foreign token is refused with invalid_token", async () => {
  const { port, id, token, stored } = await serveTracked();
  const other = await startDashboard({
    db: openExistingDb(dir),
    port: 0,
    scoreConfig,
    sections: SECTIONS,
    stderr: () => undefined,
    now: () => clock,
  });
  let foreign: string;
  try {
    foreign = await tokenFrom(other.url.replace(/\/$/, ""), `/offers/${String(id)}`);
  } finally {
    await other.close();
  }
  assert.notEqual(foreign, token);
  const companyId = String(companyIdOf("n8n"));

  for (const sent of [undefined, "", "x".repeat(token.length), `${token}x`, foreign]) {
    const fields: Record<string, string> = { status: "applied", note: "After." };
    if (sent !== undefined) fields.token = sent;
    const answer = await send(port, `/offers/${String(id)}/tracking`, { body: form(fields) });
    assert.equal(answer.status, 403, String(sent));
    assert.equal(errorCode(answer), "invalid_token");
    assert.match(answer.body, /[Rr]eload the page/);

    const research = await send(port, `/companies/${companyId}/research`, {
      body: sent === undefined ? "" : form({ token: sent }),
    });
    assert.equal(research.status, 403, String(sent));
    assert.equal(errorCode(research), "invalid_token");
  }
  assert.deepEqual(trackingOf(id), stored);
  assert.deepEqual(queueRows(), []);
});

test("saving status and note redirects to the offer, which shows them and the save date", async () => {
  const { base, port } = await serve();
  const id = idOf("Fresh Support Engineer");
  const token = await tokenFrom(base, `/offers/${String(id)}`);

  const answer = await send(port, `/offers/${String(id)}/tracking`, {
    body: form({ token, status: "applied", note: "Sent CV.\r\nCall on Friday." }),
  });

  assert.equal(answer.status, 303);
  assert.equal(answer.headers.location, `/offers/${String(id)}`);
  assert.deepEqual(trackingOf(id), {
    status: "applied",
    note: "Sent CV.\nCall on Friday.",
    updated_at: "2026-12-04T10:00:00.000Z",
  });
  const page = await (await fetch(`${base}/offers/${String(id)}`)).text();
  assert.ok(page.includes('<option value="applied" selected>applied</option>'));
  assert.ok(page.includes(">\nSent CV.\nCall on Friday.</textarea>"));
  assert.ok(page.includes("Last saved 2026-12-04."));
  const list = await (await fetch(`${base}/`)).text();
  assert.match(
    list,
    /Fresh Support Engineer[\s\S]*?<td class="c-status" data-label="Status"><span class="badge status-applied">applied<\/span><\/td>/,
  );
  assert.equal(stderrLog.join(""), "");
});

test("a gone offer can be saved and an empty note clears the note", async () => {
  const { base, port } = await serve();
  const id = idOf("Gone Designer");
  const token = await tokenFrom(base, `/offers/${String(id)}`);
  const save = (fields: Record<string, string>) =>
    send(port, `/offers/${String(id)}/tracking`, { body: form({ token, ...fields }) });

  assert.equal((await save({ status: "applied", note: "Old note." })).status, 303);
  clock = "2026-12-05T08:00:00.000Z";
  assert.equal((await save({ status: "interesting", note: "" })).status, 303);

  assert.deepEqual(trackingOf(id), {
    status: "interesting",
    note: "",
    updated_at: "2026-12-05T08:00:00.000Z",
  });
  const page = await (await fetch(`${base}/offers/${String(id)}`)).text();
  assert.ok(page.includes('<option value="interesting" selected>interesting</option>'));
  assert.ok(page.includes('id="note">\n</textarea>'));
});

test("an invalid status or note gives 400 and keeps the stored values", async () => {
  const { port, id, token, stored } = await serveTracked();
  const tracking = `/offers/${String(id)}/tracking`;

  const status = await send(port, tracking, { body: form({ token, status: "done", note: "" }) });
  assert.equal(status.status, 400);
  assert.equal(errorCode(status), "invalid_status");

  const long = await send(port, tracking, {
    body: form({ token, status: "applied", note: "a".repeat(4001) }),
  });
  assert.equal(long.status, 400);
  assert.equal(errorCode(long), "invalid_note");

  const missing = await send(port, tracking, { body: form({ token, status: "applied" }) });
  assert.equal(missing.status, 400);
  assert.equal(errorCode(missing), "invalid_note");

  assert.deepEqual(trackingOf(id), stored);
});

test("saving an unknown offer gives 404 offer_not_found", async () => {
  const { base, port } = await serve();
  const token = await tokenFrom(base, `/offers/${String(idOf("Fresh Support Engineer"))}`);

  const answer = await send(port, "/offers/999999/tracking", {
    body: form({ token, status: "applied", note: "" }),
  });

  assert.equal(answer.status, 404);
  assert.equal(errorCode(answer), "offer_not_found");
});

test("Research now queues the company as requested and runs nothing", async () => {
  const { base, port } = await serve();
  const id = String(companyIdOf("n8n"));
  const token = await tokenFrom(base, `/companies/${id}`);

  const first = await send(port, `/companies/${id}/research`, { body: form({ token }) });
  assert.equal(first.status, 303);
  assert.equal(first.headers.location, `/companies/${id}`);
  const page = await (await fetch(`${base}/companies/${id}`)).text();
  assert.ok(page.includes("Research requested on 2026-12-04"));
  assert.ok(page.includes("<code>npm run research</code> researches it."));
  assert.ok(!page.includes(`action="/companies/${id}/research"`));

  clock = "2026-12-05T08:00:00.000Z";
  const second = await send(port, `/companies/${id}/research`, { body: form({ token }) });
  assert.equal(second.status, 303);
  const again = await (await fetch(`${base}/companies/${id}`)).text();
  assert.ok(again.includes("Research requested on 2026-12-04"));
  assert.deepEqual(
    queueRows().map((row) => [row.reason, row.queued_at]),
    [["requested", "2026-12-04T10:00:00.000Z"]],
  );
});

test("the dashboard cannot be given runClaude, so it never calls claude -p", () => {
  const runClaude: RunClaude = () => Promise.reject(new Error("never called"));
  // Type-level guard: `npm run typecheck` fails if startDashboard ever accepts runClaude.
  const start = () =>
    startDashboard({
      db: openDb(dir),
      port: 0,
      scoreConfig,
      sections: SECTIONS,
      stderr: () => undefined,
      now: () => clock,
      // @ts-expect-error The dashboard takes no runClaude.
      runClaude,
    });
  assert.equal(typeof start, "function");
});

test("Research now for an unknown company gives 404, for an unsupported ATS 400", async () => {
  const { base, port } = await serve((db) => {
    upsertCompany(db, { name: "Elsewhere", ats: "other", slug: "elsewhere" }, OLD);
  });
  const token = await tokenFrom(base, `/companies/${String(companyIdOf("n8n"))}`);

  const missing = await send(port, "/companies/999999/research", { body: form({ token }) });
  assert.equal(missing.status, 404);
  assert.equal(errorCode(missing), "company_not_found");

  const other = String(companyIdOf("Elsewhere"));
  const unsupported = await send(port, `/companies/${other}/research`, { body: form({ token }) });
  assert.equal(unsupported.status, 400);
  assert.equal(errorCode(unsupported), "research_unsupported");
  assert.deepEqual(queueRows(), []);
});

test("serving pages and errors leaves every table's rows unchanged", async () => {
  const { base } = await serve((db) => {
    seedDossier(db);
    seedQueued(db);
  });
  const before = allRows();

  for (const p of [
    "/",
    `/offers/${String(idOf("Old Backend Engineer"))}`,
    `/companies/${String(companyIdOf("n8n"))}`,
    "/nope",
    "/?company=abc",
  ]) {
    await (await fetch(`${base}${p}`)).text();
  }

  assert.deepEqual(allRows(), before);
});

// The hard filter's verdict and the stylesheet on every page (dashboard-polish).

const REJECT: FilterResult = {
  verdict: "reject",
  reasons: [
    { rule: "remote", outcome: "reject", detail: "Hybrid in Berlin" },
    { rule: "salary", outcome: "reject", detail: "60000 EUR/year below 70000" },
  ],
};

/** Adds a scored offer at n8n that the hard filter rejected, and one at Resend. */
function seedRejected(db: DatabaseSync): void {
  const n8n = Number(db.prepare("SELECT id FROM companies WHERE name = 'n8n'").get()?.id);
  const resend = Number(db.prepare("SELECT id FROM companies WHERE name = 'Resend'").get()?.id);
  upsertOffer(db, n8n, offer("5", "Rejected Hybrid Engineer"), AFTER, REJECT);
  upsertOffer(db, resend, offer("6", "Rejected Resend Engineer"), AFTER, REJECT);
  const id = Number(db.prepare("SELECT id FROM offers WHERE ats_id = '5'").get()?.id);
  upsertScore(db, id, score(4), { inputHash: "h", model: "sonnet", scoredAt: AFTER });
}

test("GET / hides rejected offers and states the hidden count; ?filtered=1 lists them marked", async () => {
  const { base } = await serve(seedRejected);
  const before = allRows();

  const hidden = await (await fetch(`${base}/`)).text();
  assert.doesNotMatch(hidden, /Rejected Hybrid Engineer/);
  assert.doesNotMatch(hidden, /Rejected Resend Engineer/);
  assert.match(hidden, /3 offers shown, 2 new, 2 hidden by the hard filter\./);

  const byCompany = await (await fetch(`${base}/?company=${String(companyIdOf("n8n"))}`)).text();
  assert.match(byCompany, /2 offers shown, 1 new, 1 hidden by the hard filter\./);

  const shown = await (await fetch(`${base}/?filtered=1`)).text();
  assert.match(shown, /Rejected Hybrid Engineer/);
  assert.match(shown, /5 offers shown, 4 new\./);
  assert.doesNotMatch(shown, /hidden by the hard filter/);
  assert.match(shown, /name="filtered" value="1" checked/);
  assert.match(
    shown,
    /<tr class="muted">[\s\S]*?Rejected Hybrid Engineer[\s\S]*?filtered out: remote, salary<\/span>/,
  );

  assert.deepEqual(allRows(), before);
});

test("GET /?filtered=true gives 400 invalid_filtered", async () => {
  const { base } = await serve();

  const res = await fetch(`${base}/?filtered=true`);

  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { code: string } }).error.code, "invalid_filtered");
});

test("the offer page of a rejected offer shows the hard filter's reasons", async () => {
  const { base } = await serve(seedRejected);

  const html = await (
    await fetch(`${base}/offers/${String(idOf("Rejected Hybrid Engineer"))}`)
  ).text();

  assert.match(html, /The hard filter rejected this offer on 2026-12-03\./);
  assert.match(html, /<td>salary<\/td>\s*<td>reject<\/td>\s*<td>60000 EUR\/year below 70000<\/td>/);
});

test("No inline styles: the list, a rejected offer and a researched company link the stylesheet only", async () => {
  const { base } = await serve((db) => {
    seedRejected(db);
    seedDossier(db);
  });

  for (const p of [
    "/?filtered=1&gone=1&disqualified=1",
    `/offers/${String(idOf("Rejected Hybrid Engineer"))}`,
    `/companies/${String(companyIdOf("n8n"))}`,
  ]) {
    const res = await fetch(`${base}${p}`);
    const html = await res.text();
    assert.equal(res.status, 200, p);
    assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'), p);
    assert.doesNotMatch(html, /<style/i, p);
    assert.doesNotMatch(html, /style=/i, p);
  }
});
