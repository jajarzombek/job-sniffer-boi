import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { CompanyResearch, OfferDetail, StoredDossier } from "../src/db.ts";
import { companyPage, escapeHtml, listPage, offerPage } from "../src/dashboard/html.ts";
import type { Findings } from "../src/prompts/research.ts";
import { sectionsFor } from "../src/sections.ts";
import type { ListFilters, ListView } from "../src/dashboard/view.ts";
import type { CriterionDef } from "../src/score.ts";

type Row = ListView["rows"][number];

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: 1,
    companyId: 1,
    companyName: "n8n",
    title: "Backend Engineer",
    locations: { shown: ["Remote", "Poland"], more: 0, full: "Remote, Poland" },
    compensation: "100k EUR",
    url: "https://jobs.ashbyhq.com/n8n/1",
    postingLabel: "Ashby",
    firstSeen: "2026-12-01",
    isNew: false,
    goneAt: null,
    verdict: "pass",
    filterReasons: [],
    score: null,
    disqualifiers: [],
    status: "new",
    otherPostings: 0,
    sameCompany: [],
    ...overrides,
  };
}

function view(rows: Row[], overrides: Partial<ListView> = {}): ListView {
  return {
    rows,
    shown: rows.length,
    newCount: rows.filter((r) => r.isNew).length,
    hiddenByFilter: 0,
    lastScan: "2026-12-03T10:15:00.000Z",
    ...overrides,
  };
}

const companies = [
  { id: 1, name: "n8n" },
  { id: 2, name: "Acme" },
];

function list(v: ListView, filters: ListFilters = { gone: false }) {
  return listPage(v, { companies, filters });
}

function detail(overrides: Partial<OfferDetail> = {}): OfferDetail {
  return {
    id: 7,
    companyId: 1,
    companyName: "n8n",
    title: "Backend Engineer",
    ats: "ashby",
    department: "Engineering",
    team: "Core",
    employmentType: "FullTime",
    workplaceType: "Remote",
    locations: '["Remote","Poland"]',
    url: "https://jobs.ashbyhq.com/n8n/7",
    publishedAt: "2026-11-20T08:00:00.000Z",
    compensation: "100k EUR",
    description: "First paragraph.\n\nSecond paragraph.",
    firstSeenAt: "2026-12-01T10:00:00.000Z",
    lastSeenAt: "2026-12-03T10:15:00.000Z",
    goneAt: null,
    verdict: "pass",
    filterReasons: [],
    filteredAt: "2026-12-03T10:15:00.000Z",
    score: null,
    status: "new",
    note: "",
    trackingUpdatedAt: null,
    ...overrides,
  };
}

const CRITERIA: CriterionDef[] = [
  { key: "growth", description: "room to grow", weight: 25 },
  { key: "stack", description: "fit of the tech stack", weight: 20 },
  { key: "salary", description: null, weight: 20 },
  { key: "stability", description: "company stability", weight: 15 },
  { key: "remote_culture", description: "remote work culture", weight: 10 },
  { key: "product_interest", description: "interest in the product", weight: 10 },
];

const NONE: CompanyResearch = { dossier: null, queue: null };

/** A form token as the dashboard makes one: 32 random bytes, base64url. */
const TOKEN = "q3VbX9n2k8L0pR7sT1uW4yZ6aC5eG8iJ0mO3rU6xA9d";

const SCORE: NonNullable<OfferDetail["score"]> = {
  ratings: {
    growth: { rating: 5, reason: "Builds LLM features." },
    stack: { rating: 4, reason: "TypeScript and Node." },
    salary: { rating: 3, reason: "At the threshold." },
    stability: { rating: 4, reason: "Well funded." },
    remote_culture: { rating: 5, reason: "Fully remote." },
    product_interest: { rating: 2, reason: "No AI or climate angle." },
  },
  disqualifiers: [{ name: "travel", reason: "Monthly client visits." }],
  scoredAt: "2026-12-03T10:20:00.000Z",
};

test("escapeHtml replaces the five special characters", () => {
  assert.equal(escapeHtml(`& < > " '`), "&amp; &lt; &gt; &quot; &#39;");
  assert.equal(escapeHtml("plain"), "plain");
});

test("list page escapes title, compensation, query, company and locations", () => {
  const html = list(
    view([
      row({
        title: "<script>alert(1)</script>",
        compensation: '"><img src=x onerror=alert(1)>',
        companyName: "<b>Co</b>",
        locations: { shown: ["<i>Mars</i>"], more: 0, full: "<i>Mars</i>" },
      }),
    ]),
    { q: '"><script>', gone: false },
  );
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
  assert.ok(html.includes("&lt;b&gt;Co&lt;/b&gt;"));
  assert.ok(html.includes("&lt;i&gt;Mars&lt;/i&gt;"));
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<b>"));
  assert.ok(!html.includes("<i>"));
});

test("list page escapes company names in the filter select", () => {
  const html = listPage(view([]), {
    companies: [{ id: 1, name: '"><script>' }],
    filters: { gone: false },
  });
  assert.ok(!html.includes("<script"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
});

test("list page keeps the filters in the form", () => {
  const html = list(view([row()]), { companyId: 2, q: "back", gone: true });
  assert.match(html, /<form method="get" action="\/" class="filters">/);
  assert.match(html, /<option value="2" selected>Acme<\/option>/);
  assert.match(html, /<option value="1">n8n<\/option>/);
  assert.match(html, /<option value="">All companies<\/option>/);
  assert.match(html, /name="q" value="back"/);
  assert.match(html, /name="gone" value="1" checked/);
});

test("list page without filters selects nothing", () => {
  const html = list(view([row()]));
  assert.ok(!html.includes("selected"));
  assert.ok(!html.includes("checked"));
  assert.match(html, /name="q" value=""/);
});

test("list page shows counts, last scan and the new mark", () => {
  const html = list(view([row({ isNew: true }), row({ id: 2, title: "Other" })]));
  assert.ok(html.includes("2 offers"));
  assert.ok(html.includes("1 new"));
  assert.ok(html.includes("2026-12-03"));
  assert.ok(html.includes("10:15"));
  assert.equal(html.match(/class="badge badge-new"/g)?.length, 1);
});

test("list page without a scan says so and shows one offer in the singular", () => {
  const html = list(view([row()], { lastScan: undefined }));
  assert.ok(html.includes("1 offer"));
  assert.ok(!html.includes("1 offers"));
  assert.ok(html.includes("No scan yet"));
});

test("list page says no offers match when empty", () => {
  const html = list(view([]));
  assert.ok(html.includes("No offers match."));
  assert.ok(!html.includes("<table"));
});

test("list page shows a dash for missing compensation and marks gone offers", () => {
  const html = list(view([row({ compensation: null, goneAt: "2026-12-02" })]));
  assert.match(html, /<td class="c-comp" data-label="Compensation">-<\/td>/);
  assert.ok(html.includes('<span class="badge badge-gone">gone 2026-12-02</span>'));
  assert.ok(html.includes("2026-12-01"));
});

test("list page links https postings with rel, named after the ATS, and shows other URLs as Link not https", () => {
  const html = list(
    view([
      row(),
      row({ id: 2, url: "javascript:alert(1)" }),
      row({ id: 3, url: "http://example.com/a", postingLabel: "Posting" }),
    ]),
  );
  assert.ok(
    html.includes('<a href="https://jobs.ashbyhq.com/n8n/1" rel="noopener noreferrer">Ashby</a>'),
  );
  assert.ok(!html.includes('href="javascript'));
  assert.ok(!html.includes('href="http://'));
  assert.ok(html.includes('<span title="javascript:alert(1)">Link not https</span>'));
  assert.ok(html.includes('<span title="http://example.com/a">Link not https</span>'));
  assert.ok(html.includes('<a href="/offers/1">'));
});

test("a posting URL with a quote cannot break out of the href", () => {
  const html = list(view([row({ url: 'https://x.example/"onmouseover="alert(1)' })]));
  assert.ok(html.includes("https://x.example/&quot;onmouseover=&quot;alert(1)"));
  assert.ok(!html.includes('"onmouseover'));
});

test("list page links only the stylesheet and has no script", () => {
  const html = list(view([row()]));
  assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'));
  assert.ok(!html.includes("<script"));
  const urls = html.match(/https?:\/\/[^"'\s<]+/g) ?? [];
  assert.deepEqual(urls, ["https://jobs.ashbyhq.com/n8n/1"]);
  assert.ok(html.startsWith("<!doctype html>"));
});

test("offer page shows every field", () => {
  const html = offerPage(detail(), CRITERIA, NONE, TOKEN);
  for (const text of [
    "n8n",
    "Backend Engineer",
    "Remote, Poland",
    "100k EUR",
    "Engineering",
    "Core",
    "FullTime",
    "Remote",
    "2026-11-20",
    "2026-12-01",
    "2026-12-03",
  ]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(html.includes('<a href="https://jobs.ashbyhq.com/n8n/7" rel="noopener noreferrer">'));
  assert.ok(html.includes('<a href="/">'));
  assert.ok(!html.includes("gone"));
});

test("offer page shows dashes for missing fields", () => {
  const html = offerPage(
    detail({
      department: null,
      team: null,
      employmentType: null,
      workplaceType: null,
      publishedAt: null,
      compensation: null,
      description: null,
      locations: "not json",
    }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.equal(html.match(/<dd>-<\/dd>/g)?.length, 7);
  assert.ok(html.includes('<pre class="description">-</pre>'));
  assert.ok(!html.includes("—"));
});

test("offer page escapes the description and keeps its line breaks", () => {
  const html = offerPage(
    detail({
      title: "<script>x</script>",
      description: 'Line 1\n<img src=x onerror="a()">\n\nLine 3 & more',
    }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.ok(
    html.includes("Line 1\n&lt;img src=x onerror=&quot;a()&quot;&gt;\n\nLine 3 &amp; more"),
  );
  assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("<img"));
});

test("offer page marks a gone offer with its date and shows a non-https URL as text", () => {
  const html = offerPage(
    detail({ goneAt: "2026-12-02T09:00:00.000Z", url: "ftp://x.example/a" }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.ok(html.includes("gone since 2026-12-02"));
  assert.ok(!html.includes('href="ftp'));
  assert.ok(html.includes("ftp://x.example/a"));
});

const STYLESHEET = fs.readFileSync(
  path.join(import.meta.dirname, "..", "src", "dashboard", "style.css"),
  "utf8",
);

test("stylesheet is plain css without remote references", () => {
  assert.ok(STYLESHEET.length > 0);
  assert.ok(!STYLESHEET.includes("url("));
  assert.ok(!STYLESHEET.includes("@import"));
  assert.ok(STYLESHEET.includes("white-space: pre-wrap"));
});

/** The custom properties set on `:root` whose value is a `#rrggbb` color. */
function colorTokens(css: string): Map<string, string> {
  const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  return new Map(
    [...root.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [
      m[1] ?? "",
      (m[2] ?? "").toLowerCase(),
    ]),
  );
}

/** WCAG 2.x relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Foreground token, background token, minimum ratio: the pairs of the design's palette table. */
const PAIRS: [string, string, number][] = [
  ...["--bg", "--surface", "--raised"].flatMap((bg): [string, string, number][] => [
    ["--text", bg, 4.5],
    ["--muted", bg, 4.5],
    ["--link", bg, 4.5],
    ["--link-visited", bg, 4.5],
    ["--focus", bg, 3],
    ["--control", bg, 3],
  ]),
  ...["green", "amber", "red", "blue", "violet", "grey"].map((hue): [string, string, number] => [
    `--${hue}-fg`,
    `--${hue}-bg`,
    4.5,
  ]),
  // The primary button: page color on the link color.
  ["--bg", "--link", 4.5],
];

test("the dark palette meets WCAG AA for every pair of the design", () => {
  assert.match(STYLESHEET, /:root\s*\{[^}]*color-scheme: dark;/);
  const tokens = colorTokens(STYLESHEET);
  for (const [fg, bg, min] of PAIRS) {
    const a = tokens.get(fg);
    const b = tokens.get(bg);
    assert.ok(a !== undefined && b !== undefined, `${fg} and ${bg} are set on :root`);
    const ratio = contrast(a, b);
    assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio.toFixed(2)} is below ${String(min)}`);
  }
});

test("the contrast formula matches known WCAG values", () => {
  assert.equal(contrast("#000000", "#ffffff").toFixed(2), "21.00");
  assert.equal(contrast("#777777", "#ffffff").toFixed(2), "4.48");
  assert.equal(contrast("#e6e9ee", "#0f1216").toFixed(2), "15.43");
});

test("list page shows the weighted score first, a dash when unscored", () => {
  const html = list(view([row({ score: 79 }), row({ id: 2, title: "Other", score: null })]));
  assert.match(html, /<th class="c-score">Score<\/th>\s*<th class="c-title">Title<\/th>/);
  assert.match(html, /<td class="c-score score-high" data-label="Score">79<\/td>/);
  assert.match(html, /<td class="c-score" data-label="Score">-<\/td>/);
});

test("list page marks a disqualified offer with its disqualifier names", () => {
  const html = list(view([row({ score: 90, disqualifiers: ["intermediary", "travel"] })]), {
    gone: false,
    disqualified: true,
  });
  assert.ok(
    html.includes(
      '<span class="badge badge-disqualified">disqualified: intermediary, travel</span>',
    ),
  );
  assert.match(html, /name="disqualified" value="1" checked/);
});

test("offer page shows the weighted score, each criterion and each disqualifier", () => {
  const html = offerPage(detail({ score: SCORE }), CRITERIA, NONE, TOKEN);
  assert.ok(html.includes("Weighted score: 79"), html);
  assert.ok(html.includes("Scored 2026-12-03"));
  assert.match(
    html,
    /<td>growth<\/td>\s*<td>5<\/td>\s*<td>25<\/td>\s*<td>Builds LLM features\.<\/td>/,
  );
  assert.equal(html.match(/<tr class="criterion">/g)?.length, 6);
  assert.match(html, /<li><strong>travel<\/strong>: Monthly client visits\.<\/li>/);
});

/** Four criteria as in a user's `score.json`. */
const FOUR: CriterionDef[] = [
  { key: "stack", description: "fit of the tech stack", weight: 35 },
  { key: "salary", description: null, weight: 25 },
  { key: "stability", description: "company stability", weight: 20 },
  { key: "remote_culture", description: "remote work culture", weight: 20 },
];

const OTHER_CRITERIA = "Scored with other criteria; it will be scored again at a later scan.";

test("Scored offer: weighted score, four criteria with rating, weight and reason, the travel disqualifier", () => {
  const ratings = {
    stack: { rating: 5, reason: "TypeScript and Node." },
    salary: { rating: 3, reason: "At the threshold." },
    stability: { rating: 4, reason: "Well funded." },
    remote_culture: { rating: 4, reason: "Fully remote." },
  };
  const html = offerPage(detail({ score: { ...SCORE, ratings } }), FOUR, NONE, TOKEN);
  // (5*35 + 3*25 + 4*20 + 4*20) / 5 = 82
  assert.ok(html.includes("Weighted score: 82."), html);
  assert.ok(!html.includes(OTHER_CRITERIA));
  assert.equal(html.match(/<tr class="criterion">/g)?.length, 4);
  assert.match(
    html,
    /<td>stack<\/td>\s*<td>5<\/td>\s*<td>35<\/td>\s*<td>TypeScript and Node\.<\/td>/,
  );
  assert.match(
    html,
    /<td>salary<\/td>\s*<td>3<\/td>\s*<td>25<\/td>\s*<td>At the threshold\.<\/td>/,
  );
  assert.match(html, /<td>stability<\/td>\s*<td>4<\/td>\s*<td>20<\/td>\s*<td>Well funded\.<\/td>/);
  assert.match(
    html,
    /<td>remote_culture<\/td>\s*<td>4<\/td>\s*<td>20<\/td>\s*<td>Fully remote\.<\/td>/,
  );
  assert.match(html, /<li><strong>travel<\/strong>: Monthly client visits\.<\/li>/);
});

test("Scored with other criteria: no weighted score, the text, three stored ratings and a dash as weight", () => {
  const ratings = {
    stack: { rating: 4, reason: "TypeScript and Node." },
    salary: { rating: 3, reason: "At the threshold." },
    product_interest: { rating: 2, reason: "No AI or climate angle." },
  };
  const configured: CriterionDef[] = [
    { key: "stack", description: "fit of the tech stack", weight: 50 },
    { key: "salary", description: null, weight: 30 },
    { key: "stability", description: "company stability", weight: 20 },
  ];
  const html = offerPage(detail({ score: { ...SCORE, ratings } }), configured, NONE, TOKEN);
  assert.ok(!html.includes("Weighted score"), html);
  assert.ok(html.includes(`<p class="weighted">${OTHER_CRITERIA} Scored 2026-12-03.</p>`), html);
  assert.equal(html.match(/<tr class="criterion">/g)?.length, 3);
  assert.match(html, /<td>stack<\/td>\s*<td>4<\/td>\s*<td>50<\/td>/);
  assert.match(html, /<td>salary<\/td>\s*<td>3<\/td>\s*<td>30<\/td>/);
  assert.match(html, /<td>product_interest<\/td>\s*<td>2<\/td>\s*<td>-<\/td>/);
  assert.ok(!html.includes("<td>stability</td>"));
});

test("Scored with other criteria: a configured constructor criterion without a stored rating adds no row", () => {
  const ratings = { stack: { rating: 4, reason: "TypeScript and Node." } };
  const configured: CriterionDef[] = [
    { key: "stack", description: "fit of the tech stack", weight: 50 },
    { key: "constructor", description: "builds things", weight: 50 },
  ];
  const html = offerPage(detail({ score: { ...SCORE, ratings } }), configured, NONE, TOKEN);
  assert.ok(html.includes(`<p class="weighted">${OTHER_CRITERIA} Scored 2026-12-03.</p>`), html);
  assert.ok(!html.includes("NaN"), html);
  assert.equal(html.match(/<tr class="criterion">/g)?.length, 1);
  assert.ok(!html.includes("<td>constructor</td>"), html);
});

test("offer page says when the offer is not scored", () => {
  const html = offerPage(detail(), CRITERIA, NONE, TOKEN);
  assert.ok(html.includes("Not scored yet."));
  assert.ok(!html.includes("Weighted score"));
});

test("offer page escapes score reasons", () => {
  const ratings = { ...SCORE.ratings, stack: { rating: 4, reason: '<img src=x onerror="a()">' } };
  const disqualifiers = [{ name: "travel" as const, reason: "<script>x</script>" }];
  const html = offerPage(
    detail({ score: { ...SCORE, ratings, disqualifiers } }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.ok(html.includes("&lt;img src=x onerror=&quot;a()&quot;&gt;"));
  assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"));
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script"));
});

// Company page and research status.

const COMPANY = { id: 3, name: "n8n", ats: "ashby", slug: "n8n" };
/** The fixed sections for Spain and one extra section. */
const SECTIONS = sectionsFor({ code: "ES", name: "Spain" }, [
  {
    key: "engineering_practices",
    heading: "Engineering practices",
    description: "how code review, testing and releases are done",
  },
]);

function storedDossier(overrides: Partial<StoredDossier> = {}): StoredDossier {
  const sections: Findings["sections"] = Object.fromEntries(SECTIONS.map(({ key }) => [key, []]));
  sections.funding_revenue = [
    { text: "Raised a Series B in 2025.", sources: ["https://a.example/b", "https://b.example"] },
    { text: "Revenue grew in 2025.", sources: ["https://a.example/b"] },
    { text: "Profitable since 2026.", sources: ["https://c.example"] },
  ];
  return {
    file: "ashby-n8n.md",
    findings: { summary: "Workflow automation company.", website: "https://n8n.io", sections },
    findingsHash: "fh",
    findingsAt: "2026-12-03T10:00:00.000Z",
    prosCons: {
      pros: ["Real ML work.", "Async culture."],
      cons: ["Salary below target.", "Small team."],
    },
    prosConsHash: "ph",
    prosConsAt: "2026-12-04T09:00:00.000Z",
    model: "opus",
    ...overrides,
  };
}

const QUEUE: NonNullable<CompanyResearch["queue"]> = {
  reason: "offer",
  queuedAt: "2026-12-03T10:00:00.000Z",
  attempts: 1,
  lastError: "claude -p timed out after 600000 ms",
  lastAttemptAt: "2026-12-03T10:10:00.000Z",
};

const OFFERS = [{ id: 7, title: "Backend Engineer" }];

test("company page lists the open offers with links to their pages", () => {
  const html = companyPage(COMPANY, OFFERS, NONE, TOKEN, SECTIONS);
  assert.ok(html.includes("<h1>n8n</h1>"));
  assert.ok(html.includes('<a href="/offers/7">Backend Engineer</a>'));
  assert.ok(companyPage(COMPANY, [], NONE, TOKEN, SECTIONS).includes("No open offers."));
});

test("company page says a company is not researched", () => {
  const html = companyPage(COMPANY, OFFERS, NONE, TOKEN, SECTIONS);
  assert.ok(html.includes("Not researched."));
  assert.ok(!html.includes("Pros and cons"));
});

test("company page shows a queued company's date, attempts and last failure", () => {
  const html = companyPage(COMPANY, OFFERS, { dossier: null, queue: QUEUE }, TOKEN, SECTIONS);
  assert.ok(html.includes("Queued since 2026-12-03, 1 failed attempt."), html);
  assert.ok(html.includes("Last failure: claude -p timed out after 600000 ms"));
  const requested = companyPage(
    COMPANY,
    OFFERS,
    {
      dossier: null,
      queue: { ...QUEUE, reason: "requested", attempts: 0, lastError: null },
    },
    TOKEN,
    SECTIONS,
  );
  assert.ok(requested.includes("Research requested on 2026-12-03, 0 failed attempts."), requested);
  assert.ok(!requested.includes("Last failure"));
});

test("company page shows the dossier: status, summary, every section, sources, pros and cons", () => {
  const html = companyPage(
    COMPANY,
    OFFERS,
    { dossier: storedDossier(), queue: null },
    TOKEN,
    SECTIONS,
  );
  for (const text of [
    "Researched: findings 2026-12-03, pros and cons 2026-12-04, model opus, file companies/ashby-n8n.md.",
    "Workflow automation company.",
    '<a href="https://n8n.io" rel="noopener noreferrer">https://n8n.io</a>',
    "<li>Raised a Series B in 2025. [1][2]</li>",
    "<li>Revenue grew in 2025. [1]</li>",
    "<li>Profitable since 2026. [3]</li>",
  ]) {
    assert.ok(html.includes(text), text);
  }
  const headings = [...html.matchAll(/<h3>([^<]*)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(headings, [
    ...SECTIONS.map((s) => s.heading),
    "Pros and cons for you",
    "Sources",
  ]);
  assert.deepEqual(headings.slice(6, 9), [
    "Hiring from Spain",
    "Engineering practices",
    "Downsides",
  ]);
  assert.equal(html.match(/<p>Nothing found\.<\/p>/g)?.length, SECTIONS.length - 1);
  assert.match(
    html,
    /<h3>Pros and cons for you<\/h3>\s*<h4>Pros<\/h4>\s*<ul>\s*<li>Real ML work\.<\/li>\s*<li>Async culture\.<\/li>\s*<\/ul>\s*<h4>Cons<\/h4>\s*<ul>\s*<li>Salary below target\.<\/li>\s*<li>Small team\.<\/li>\s*<\/ul>/,
  );
  assert.match(
    html,
    /<ol class="sources">\s*<li><a href="https:\/\/a\.example\/b" rel="noopener noreferrer">https:\/\/a\.example\/b<\/a><\/li>\s*<li><a href="https:\/\/b\.example"[^>]*>https:\/\/b\.example<\/a><\/li>\s*<li><a href="https:\/\/c\.example"/,
  );
});

test("Section added after research: the on_call heading with Not researched yet.", () => {
  const withOnCall = sectionsFor({ code: "ES", name: "Spain" }, [
    {
      key: "engineering_practices",
      heading: "Engineering practices",
      description: "how code review, testing and releases are done",
    },
    { key: "on_call", heading: "On-call and incidents", description: "how on-call works" },
  ]);
  const html = companyPage(
    COMPANY,
    OFFERS,
    { dossier: storedDossier(), queue: null },
    TOKEN,
    withOnCall,
  );
  assert.match(html, /<h3>On-call and incidents<\/h3>\s*<p>Not researched yet\.<\/p>/);
  assert.equal(html.match(/Not researched yet\./g)?.length, 1);
  assert.match(html, /<h3>Engineering practices<\/h3>\s*<p>Nothing found\.<\/p>/);
});

test("a stored section no longer configured is not shown", () => {
  const base = storedDossier();
  const dossier = storedDossier({
    findings: {
      ...base.findings,
      sections: {
        ...base.findings.sections,
        legacy_section: [{ text: "Ships an LLM feature.", sources: ["https://d.example"] }],
      },
    },
  });
  const html = companyPage(COMPANY, OFFERS, { dossier, queue: null }, TOKEN, SECTIONS);
  assert.ok(!html.includes("Ships an LLM feature."));
  assert.ok(!html.includes("legacy_section"));
  assert.ok(!html.includes("https://d.example"));
  assert.equal(html.match(/<h3>/g)?.length, SECTIONS.length + 2);
});

test("a configured heading is escaped on the company page", () => {
  const sections = sectionsFor({ code: "ES", name: "Spain" }, [
    { key: "engineering_practices", heading: "<script>x</script>", description: "practices" },
  ]);
  const html = companyPage(
    COMPANY,
    OFFERS,
    { dossier: storedDossier(), queue: null },
    TOKEN,
    sections,
  );
  assert.ok(html.includes("<h3>&lt;script&gt;x&lt;/script&gt;</h3>"), html);
  assert.ok(!html.includes("<script"));
});

test("company page of a researched company queued again shows both", () => {
  const html = companyPage(
    COMPANY,
    OFFERS,
    { dossier: storedDossier(), queue: QUEUE },
    TOKEN,
    SECTIONS,
  );
  assert.ok(html.includes("Researched: findings 2026-12-03"));
  assert.ok(html.includes("Queued again since 2026-12-03, 1 failed attempt."));
});

test("company page escapes claims, pros, cons, summary and failure reasons", () => {
  const base = storedDossier();
  const dossier = storedDossier({
    findings: {
      ...base.findings,
      summary: "<b>bold</b>",
      sections: {
        ...base.findings.sections,
        layoffs: [{ text: "<script>alert(1)</script>", sources: ["https://a.example"] }],
      },
    },
    prosCons: { pros: ['"><img src=x onerror=alert(1)>'], cons: ["<iframe src=x>"] },
  });
  const html = companyPage(
    { ...COMPANY, name: "<i>Acme</i>" },
    OFFERS,
    {
      dossier,
      queue: { ...QUEUE, lastError: "<svg onload=alert(1)>" },
    },
    TOKEN,
    SECTIONS,
  );
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(html.includes("&lt;svg onload=alert(1)&gt;"));
  for (const tag of ["<script", "<img", "<svg", "<iframe", "<b>", "<i>"]) {
    assert.ok(!html.includes(tag), tag);
  }
});

test("company page shows a non-https source or website as text, never as a link", () => {
  const base = storedDossier();
  const dossier = storedDossier({
    findings: {
      ...base.findings,
      website: "javascript:alert(2)",
      sections: {
        ...base.findings.sections,
        funding_revenue: [{ text: "Claim.", sources: ["javascript:alert(1)", "http://x.example"] }],
      },
    },
  });
  const html = companyPage(COMPANY, OFFERS, { dossier, queue: null }, TOKEN, SECTIONS);
  assert.ok(html.includes("<li>javascript:alert(1)</li>"));
  assert.ok(html.includes("<li>http://x.example</li>"));
  assert.ok(html.includes("javascript:alert(2)"));
  assert.ok(!/href="(javascript|http:)/.test(html));
});

test("offer page links to its company with the research status in one line", () => {
  const researched = offerPage(
    detail({ companyId: 3 }),
    CRITERIA,
    {
      dossier: storedDossier(),
      queue: null,
    },
    TOKEN,
  );
  assert.ok(researched.includes('<a href="/companies/3">n8n</a>'));
  assert.ok(researched.includes("<dd>Researched on 2026-12-03</dd>"));
  const queued = offerPage(detail(), CRITERIA, { dossier: null, queue: QUEUE }, TOKEN);
  assert.ok(queued.includes("<dd>Queued for research since 2026-12-03</dd>"));
  assert.ok(offerPage(detail(), CRITERIA, NONE, TOKEN).includes("<dd>Not researched</dd>"));
});

// Status and note.

test("list page shows each row's status", () => {
  const html = list(
    view([
      row({ id: 1, status: "applied" }),
      row({ id: 2, status: "interesting" }),
      row({ id: 3, status: "new" }),
    ]),
  );
  assert.ok(html.includes('<th class="c-status">Status</th>'));
  const statuses = [
    ...html.matchAll(
      /<td class="c-status" data-label="Status"><span class="badge status-([a-z]+)">\1<\/span><\/td>/g,
    ),
  ].map((m) => m[1]);
  assert.deepEqual(statuses, ["applied", "interesting", "new"]);
});

test("list page keeps the chosen status in the filter form", () => {
  const html = list(view([row({ status: "applied" })]), { gone: false, status: "applied" });
  assert.match(html, /<select name="status">/);
  assert.match(html, /<option value="applied" selected>applied<\/option>/);
  assert.equal(html.match(/ selected/g)?.length, 1);
  for (const status of ["new", "interesting", "rejected"]) {
    assert.ok(html.includes(`<option value="${status}">${status}</option>`), status);
  }
  const none = list(view([row()]));
  assert.match(none, /<option value="">All but rejected<\/option>/);
});

/** The page's forms that post, each as its opening tag and content. */
function postForms(html: string): string[] {
  return [...html.matchAll(/<form method="post"[\s\S]*?<\/form>/g)].map((m) => m[0]);
}

test("offer page has the tracking form with the stored status selected and the token hidden", () => {
  const html = offerPage(
    detail({
      status: "interesting",
      note: "Ask about\nequity",
      trackingUpdatedAt: "2026-12-04T09:30:00.000Z",
    }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  const [form, ...others] = postForms(html);
  assert.ok(form !== undefined);
  assert.equal(others.length, 0);
  assert.ok(form.startsWith('<form method="post" action="/offers/7/tracking">'), form);
  assert.match(form, /<option value="interesting" selected>interesting<\/option>/);
  assert.equal(form.match(/ selected/g)?.length, 1);
  assert.match(form, /<textarea name="note" maxlength="4000"[^>]*>\nAsk about\nequity<\/textarea>/);
  assert.ok(form.includes(`<input type="hidden" name="token" value="${TOKEN}">`));
  assert.equal(html.split(TOKEN).length, 2, "the token appears once");
  assert.ok(!/(href|action)="[^"]*q3VbX9/.test(html));
  assert.ok(html.includes("Last saved 2026-12-04"));
});

test("offer page of an untouched offer selects new, has an empty note and says never saved", () => {
  const html = offerPage(detail(), CRITERIA, NONE, TOKEN);
  assert.match(html, /<option value="new" selected>new<\/option>/);
  assert.match(html, /<textarea name="note" maxlength="4000"[^>]*>\n<\/textarea>/);
  assert.ok(html.includes("Never saved"));
});

test("offer page of a gone offer still has the tracking form", () => {
  const html = offerPage(detail({ goneAt: "2026-12-02T08:00:00.000Z" }), CRITERIA, NONE, TOKEN);
  assert.equal(postForms(html).length, 1);
});

test("offer page escapes the note so it cannot close the textarea", () => {
  const html = offerPage(
    detail({ note: "</textarea><script>alert(1)</script>" }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.ok(html.includes("&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script"));
  assert.equal(html.match(/<\/textarea>/g)?.length, 1);
});

// Research now.

const RESEARCH_FORM = '<form method="post" action="/companies/3/research">';

test("company page has the Research now form for a researched, a queued and an unresearched company", () => {
  for (const research of [
    { dossier: storedDossier(), queue: null },
    { dossier: null, queue: QUEUE },
    NONE,
  ]) {
    const html = companyPage(COMPANY, OFFERS, research, TOKEN, SECTIONS);
    const [form, ...others] = postForms(html);
    assert.equal(others.length, 0);
    assert.ok(form?.startsWith(RESEARCH_FORM), form);
    assert.ok(form?.includes(`<input type="hidden" name="token" value="${TOKEN}">`));
    assert.ok(form?.includes('<button type="submit">Research now</button>'));
    assert.equal(html.split(TOKEN).length, 2, "the token appears once");
  }
});

test("company page of a requested company says so, names npm run research and has no form", () => {
  const requested = { ...QUEUE, reason: "requested" as const, attempts: 0, lastError: null };
  for (const dossier of [null, storedDossier()]) {
    const html = companyPage(COMPANY, OFFERS, { dossier, queue: requested }, TOKEN, SECTIONS);
    assert.ok(html.includes("Research requested on 2026-12-03"), html);
    assert.ok(html.includes("<code>npm run research</code>"));
    assert.equal(postForms(html).length, 0);
    assert.ok(!html.includes(TOKEN));
  }
});

test("company page of a company on an ATS without a board URL has no Research now form", () => {
  const html = companyPage({ ...COMPANY, ats: "other" }, OFFERS, NONE, TOKEN, SECTIONS);
  assert.equal(postForms(html).length, 0);
  assert.ok(!html.includes(TOKEN));
});

// Layout, verdict marks and the hard filter (dashboard-polish).

/** The `<tr>` of the offer with this id in the list's body. */
function rowOf(html: string, id: number): string {
  const match = new RegExp(
    `<tr[^>]*>(?:(?!</tr>)[\\s\\S])*?href="/offers/${String(id)}"[\\s\\S]*?</tr>`,
  ).exec(html);
  assert.ok(match, `row ${String(id)}`);
  return match[0];
}

test("Offers listed: a row with other postings of the same role says how many", () => {
  const html = list(view([row({ id: 1, otherPostings: 2 }), row({ id: 2, title: "Solo" })]));
  assert.ok(rowOf(html, 1).includes('<span class="badge badge-postings">+2 postings</span>'));
  assert.ok(!rowOf(html, 2).includes('class="badge badge-postings"'));
  const one = list(view([row({ id: 1, otherPostings: 1 })]));
  assert.ok(rowOf(one, 1).includes(">+1 posting</span>"));
});

test("Offers listed: other offers of the company fold under the row, linked and escaped", () => {
  const html = list(
    view([
      row({
        id: 1,
        sameCompany: [
          { id: 8, title: "Frontend <Engineer>", score: 71, isNew: true, otherPostings: 2 },
          { id: 9, title: "Designer", score: null, isNew: false, otherPostings: 0 },
        ],
      }),
    ]),
  );
  const tr = rowOf(html, 1);
  assert.ok(tr.includes('<details class="company-more"><summary>+2 more at n8n</summary>'));
  assert.ok(tr.includes('<a href="/offers/8">Frontend &lt;Engineer&gt;</a>'));
  assert.ok(tr.includes('<a href="/offers/9">Designer</a>'));
  assert.ok(tr.includes(">+2 postings</span>"));
  assert.ok(tr.includes('<span class="badge badge-new">new</span>'));
  assert.ok(!rowOf(list(view([row({ id: 2 })])), 2).includes("company-more"));
});

/** The cells' labels in order, for one row. */
function labels(tr: string): string[] {
  return [...tr.matchAll(/<td[^>]* data-label="([^"]+)"/g)].map((m) => m[1] ?? "");
}

const COLUMNS = [
  "Score",
  "Title",
  "Company",
  "Locations",
  "Compensation",
  "Status",
  "Seen",
  "Posting",
];

test("Offers listed: three rows with every column, a colgroup and the count", () => {
  const html = list(
    view([
      row({ id: 1, score: 80 }),
      row({ id: 2, title: "Second", score: 60, compensation: null }),
      row({ id: 3, companyId: 2, companyName: "Resend", title: "Third", score: 10 }),
    ]),
  );
  assert.ok(html.includes("3 offers shown"));
  assert.match(
    html,
    /<colgroup>\s*<col class="c-score">\s*<col class="c-title">\s*<col class="c-company">\s*<col class="c-loc">\s*<col class="c-comp">\s*<col class="c-status">\s*<col class="c-seen">\s*<col class="c-post">\s*<\/colgroup>/,
  );
  const headers = [...html.matchAll(/<th class="c-[a-z]+">([^<]+)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(headers, COLUMNS);
  for (const id of [1, 2, 3]) assert.deepEqual(labels(rowOf(html, id)), COLUMNS, String(id));
  assert.ok(rowOf(html, 1).includes('class="c-score score-high"'));
  assert.ok(rowOf(html, 2).includes('class="c-score score-mid"'));
  assert.ok(rowOf(html, 3).includes('class="c-score score-low"'));
  assert.ok(rowOf(html, 3).includes('<a href="/companies/2">Resend</a>'));
  assert.ok(
    rowOf(html, 1).includes(
      '<td class="c-seen" data-label="Seen"><time datetime="2026-12-01">2026-12-01</time></td>',
    ),
  );
  assert.ok(rowOf(html, 2).includes('<td class="c-comp" data-label="Compensation">-</td>'));
  assert.ok(rowOf(html, 1).includes('<span class="badge status-new">new</span>'));
});

test("score bands: 75 and up high, 50 to 74 mid, below 50 low", () => {
  const html = list(
    view([75, 74, 50, 49].map((score, i) => row({ id: i + 1, title: `T${String(i)}`, score }))),
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((id) => /class="c-score (score-[a-z]+)"/.exec(rowOf(html, id))?.[1]),
    ["score-high", "score-mid", "score-mid", "score-low"],
  );
});

test("Long location list shortened: two shown, +N more, the full list in title", () => {
  const html = list(
    view([
      row({
        locations: {
          shown: ["Cyprus", "Finland"],
          more: 3,
          full: "Cyprus; Finland; Ireland; Malta, Poland",
        },
      }),
    ]),
  );
  assert.ok(
    html.includes(
      '<td class="c-loc" data-label="Locations" title="Cyprus; Finland; Ireland; Malta, Poland">Cyprus, Finland <span class="more">+3 more</span></td>',
    ),
    html,
  );
});

test("Short location list kept: no more text", () => {
  const html = list(
    view([row({ locations: { shown: ["Remote - Europe"], more: 0, full: "Remote - Europe" } })]),
  );
  assert.ok(
    html.includes(
      '<td class="c-loc" data-label="Locations" title="Remote - Europe">Remote - Europe</td>',
    ),
  );
  assert.ok(!html.includes("more"));
});

test("a location cannot break out of the title attribute", () => {
  const html = list(
    view([row({ locations: { shown: ['"><img src=x>'], more: 0, full: '"><img src=x>' } })]),
  );
  assert.ok(html.includes('title="&quot;&gt;&lt;img src=x&gt;"'));
  assert.ok(!html.includes("<img"));
});

test("Posting link named after the ATS: the URL is not shown as text in the row", () => {
  const html = list(view([row({ url: "https://jobs.ashbyhq.com/n8n/123" })]));
  const tr = rowOf(html, 1);
  assert.ok(
    tr.includes(
      '<td class="c-post" data-label="Posting"><a href="https://jobs.ashbyhq.com/n8n/123" rel="noopener noreferrer">Ashby</a></td>',
    ),
  );
  assert.ok(!tr.includes(">https://"));
});

const REJECTED: Partial<Row> = {
  verdict: "reject",
  filterReasons: [
    { rule: "remote", outcome: "reject", detail: "Hybrid in Berlin" },
    { rule: "salary", outcome: "reject", detail: "60000 EUR/year below 70000" },
    { rule: "remote", outcome: "reject", detail: "Office days" },
  ],
};

test("Rejected offer hidden: the summary states the hidden count and the checkbox is off", () => {
  const html = list(view([row()], { hiddenByFilter: 1 }));
  assert.ok(html.includes("1 offer shown, 0 new, 1 hidden by the hard filter."), html);
  assert.match(html, /<input type="checkbox" name="filtered" value="1">/);
  assert.ok(html.includes('<a href="/">Reset</a>'));
});

test("Hidden count stated: none with filtered=1", () => {
  const filtered = list(view([row(), row({ id: 2, title: "R", ...REJECTED })]), {
    gone: false,
    filtered: true,
  });
  assert.ok(!filtered.includes("hidden by the hard filter"));
  assert.ok(filtered.includes("2 offers shown, 0 new."));
  const none = list(view([row()]));
  assert.ok(none.includes("0 hidden by the hard filter"));
});

test("list page prints the view's hidden count", () => {
  const html = list(view([], { hiddenByFilter: 1 }), { gone: false, companyId: 1 });
  assert.ok(html.includes("0 offers shown, 0 new, 1 hidden by the hard filter."));
});

test("Rejected offers shown on request: marked filtered out with the rules, muted, the checkbox checked", () => {
  const html = list(
    view([row(), row({ id: 2, title: "Rejected", ...REJECTED }), row({ id: 3, verdict: null })]),
    { gone: false, filtered: true },
  );
  assert.match(html, /name="filtered" value="1" checked/);
  const tr = rowOf(html, 2);
  assert.ok(tr.startsWith('<tr class="muted">'), tr);
  assert.ok(
    tr.includes(
      '<span class="badge badge-filtered" title="remote: Hybrid in Berlin; salary: 60000 EUR/year below 70000; remote: Office days">filtered out: remote, salary</span>',
    ),
    tr,
  );
  for (const id of [1, 3]) {
    assert.ok(!rowOf(html, id).includes("filtered out"), String(id));
    assert.ok(rowOf(html, id).startsWith("<tr>"), String(id));
  }
});

test("Unknown data shown on a passing offer", () => {
  const html = list(
    view([
      row({
        filterReasons: [{ rule: "salary", outcome: "unknown", detail: "No salary given" }],
      }),
    ]),
  );
  const tr = rowOf(html, 1);
  assert.ok(
    tr.includes(
      '<span class="badge badge-unknown" title="salary: No salary given">unknown: salary</span>',
    ),
    tr,
  );
  assert.ok(tr.startsWith("<tr>"));
});

test("a reason detail is escaped in the badge title", () => {
  const html = list(
    view([
      row({
        verdict: "reject",
        filterReasons: [
          { rule: "title", outcome: "reject", detail: '"><script>alert(1)</script>' },
        ],
      }),
    ]),
    { gone: false, filtered: true },
  );
  assert.ok(html.includes('title="title: &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"'));
  assert.ok(!html.includes("<script"));
});

test("gone and disqualified rows are muted; the new badge comes before the title", () => {
  const html = list(
    view([
      row({ id: 1, goneAt: "2026-12-02" }),
      row({ id: 2, disqualifiers: ["travel"] }),
      row({ id: 3, isNew: true }),
    ]),
  );
  assert.ok(rowOf(html, 1).startsWith('<tr class="muted">'));
  assert.ok(rowOf(html, 2).startsWith('<tr class="muted">'));
  assert.ok(rowOf(html, 3).startsWith("<tr>"));
  assert.match(
    rowOf(html, 3),
    /<span class="badge badge-new">new<\/span>\s*<a href="\/offers\/3">/,
  );
});

test("list page has the header, the search field and the Show group", () => {
  const html = list(view([row()]), { gone: false, q: "x" });
  assert.ok(html.includes('<a class="home" href="/">Job sniffer boi</a>'));
  assert.match(html, /<input type="search" name="q" value="x" maxlength="200">/);
  assert.match(html, /<legend>Show<\/legend>/);
  for (const name of ["gone", "disqualified", "filtered"]) {
    assert.match(html, new RegExp(`<input type="checkbox" name="${name}" value="1">`), name);
  }
});

/** The page's Hard filter section. */
function hardFilter(html: string): string {
  const match = /<section class="card hard-filter">[\s\S]*?<\/section>/.exec(html);
  assert.ok(match, "hard filter section");
  return match[0];
}

test("offer page: Rejected offer lists each reason's rule, outcome and detail with the date", () => {
  const html = offerPage(
    detail({
      verdict: "reject",
      filteredAt: "2026-12-03T10:15:00.000Z",
      filterReasons: [
        { rule: "salary", outcome: "reject", detail: "60000 EUR/year below 70000" },
        { rule: "level", outcome: "unknown", detail: "<b>no level</b>" },
      ],
    }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  const section = hardFilter(html);
  assert.ok(section.includes("<h2>Hard filter</h2>"));
  assert.ok(section.includes("The hard filter rejected this offer on 2026-12-03."), section);
  assert.match(
    section,
    /<tr>\s*<td>salary<\/td>\s*<td>reject<\/td>\s*<td>60000 EUR\/year below 70000<\/td>\s*<\/tr>/,
  );
  assert.ok(section.includes("<td>&lt;b&gt;no level&lt;/b&gt;</td>"));
  assert.ok(!html.includes("<b>"));
  assert.ok(html.includes('<span class="badge badge-filtered">filtered out</span>'));
});

test("offer page escapes a reason detail inside the Hard filter section", () => {
  const html = offerPage(
    detail({
      verdict: "reject",
      filterReasons: [{ rule: "salary", outcome: "reject", detail: '"><script>alert(1)</script>' }],
    }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  const section = hardFilter(html);
  assert.ok(section.includes("<td>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</td>"), section);
  assert.ok(!html.includes("<script"));
});

test("offer page: Passed with no reasons", () => {
  const section = hardFilter(offerPage(detail(), CRITERIA, NONE, TOKEN));
  assert.ok(section.includes("This offer passed the hard filter on 2026-12-03."), section);
  assert.ok(section.includes("No reasons."));
  assert.ok(!section.includes("<table"));
});

test("offer page: Offer never checked", () => {
  const html = offerPage(
    detail({ verdict: null, filterReasons: [], filteredAt: null }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  const section = hardFilter(html);
  assert.ok(section.includes("Not checked by the hard filter."), section);
  assert.ok(!section.includes("<table"));
  assert.ok(!html.includes("badge-filtered"));
  assert.ok(!html.includes("badge-passed"));
});

test("offer page: Full location list, with no more text", () => {
  const html = offerPage(
    detail({ locations: '["Cyprus; Finland; Ireland; Malta", "Poland"]' }),
    CRITERIA,
    NONE,
    TOKEN,
  );
  assert.ok(html.includes("<dd>Cyprus; Finland; Ireland; Malta, Poland</dd>"));
  assert.ok(!html.includes("more"));
});

test("offer page: Open offer has the header, breadcrumb, badges and every section", () => {
  const html = offerPage(detail({ status: "applied" }), CRITERIA, NONE, TOKEN);
  assert.ok(html.includes('<a class="home" href="/">Job sniffer boi</a>'));
  assert.match(
    html,
    /<nav class="crumbs" aria-label="Breadcrumb"><a href="\/">Offers<\/a> \/ <a href="\/companies\/1">n8n<\/a> \/ <span aria-current="page">Backend Engineer<\/span><\/nav>/,
  );
  assert.ok(html.includes('<span class="badge status-applied">applied</span>'));
  assert.ok(html.includes('<span class="badge badge-passed">passed</span>'));
  const headings = [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(headings, ["Hard filter", "Your tracking", "Score", "Description"]);
  assert.ok(html.includes("First paragraph.\n\nSecond paragraph."));
});

test("company page links the stylesheet and has the header and breadcrumb", () => {
  const html = companyPage(COMPANY, OFFERS, NONE, TOKEN, SECTIONS);
  assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'));
  assert.ok(html.includes('<a class="home" href="/">Job sniffer boi</a>'));
  assert.ok(
    html.includes(
      '<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Offers</a> / <span aria-current="page">n8n</span></nav>',
    ),
  );
});

test("company page puts the research status, form and dossier sections in cards", () => {
  const html = companyPage(
    COMPANY,
    OFFERS,
    { dossier: storedDossier(), queue: null },
    TOKEN,
    SECTIONS,
  );
  assert.match(html, /<section class="card">\s*<h3>Pros and cons for you<\/h3>/);
  assert.match(
    html,
    /<section class="card">\s*<form method="post" action="\/companies\/3\/research">/,
  );
  assert.equal(html.match(/<section class="card">\s*<h3>/g)?.length, SECTIONS.length + 2);
});

test("no page has a style element or a style attribute", () => {
  const pages = [
    list(view([row({ ...REJECTED, goneAt: "2026-12-02", disqualifiers: ["travel"] })]), {
      gone: true,
      disqualified: true,
      filtered: true,
    }),
    offerPage(detail({ score: SCORE, verdict: "reject" }), CRITERIA, NONE, TOKEN),
    companyPage(COMPANY, OFFERS, { dossier: storedDossier(), queue: QUEUE }, TOKEN, SECTIONS),
  ];
  for (const html of pages) {
    assert.ok(html.includes('<link rel="stylesheet" href="/style.css">'));
    assert.ok(!/<style/i.test(html));
    assert.ok(!/\sstyle=/i.test(html));
  }
});
