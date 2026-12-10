import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUSES, type OfferListRow } from "../src/db.ts";
import {
  atsLabel,
  buildList,
  parseListQuery,
  parseTrackingForm,
  postingLink,
  ruleNames,
  shortLocations,
} from "../src/dashboard/view.ts";
import type { CriterionDef } from "../src/score.ts";

function parse(query: string) {
  return parseListQuery(new URLSearchParams(query));
}

function errorCode(result: ReturnType<typeof parseListQuery>): string | undefined {
  return result.ok ? undefined : result.code;
}

/**
 * An offer whose default company and title are unique per id, so default offers are neither one
 * role nor one company.
 */
function offer(overrides: Partial<OfferListRow> = {}): OfferListRow {
  return {
    id: 1,
    companyId: overrides.id ?? 1,
    companyName: "n8n",
    title: `Backend Engineer ${String(overrides.id ?? 1)}`,
    ats: "ashby",
    locations: '["Remote"]',
    compensation: null,
    url: "https://jobs.ashbyhq.com/n8n/1",
    firstSeenAt: "2026-12-01T10:00:00.000Z",
    goneAt: null,
    verdict: "pass",
    filterReasons: [],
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

/** Stored ratings all equal to `rating`, with the given disqualifier names. */
function score(rating: number, disqualifiers: string[] = []): OfferListRow["score"] {
  return {
    ratings: {
      growth: rating,
      stack: rating,
      salary: rating,
      stability: rating,
      remote_culture: rating,
      product_interest: rating,
    },
    disqualifiers,
  };
}

const noFilters = { gone: false };

test("parseListQuery: missing and empty parameters mean no filter", () => {
  assert.deepEqual(parse(""), { ok: true, filters: { gone: false } });
  assert.deepEqual(parse("company=&q=&gone="), { ok: true, filters: { gone: false } });
});

test("parseListQuery: valid values are returned, q is trimmed, unknown parameters are ignored", () => {
  assert.deepEqual(parse("company=12&q=%20backend%20&gone=1&utm=x"), {
    ok: true,
    filters: { companyId: 12, q: "backend", gone: true },
  });
  assert.deepEqual(parse("q=%20%20"), { ok: true, filters: { gone: false } });
});

test("parseListQuery: uses the first value of a repeated parameter", () => {
  assert.deepEqual(parse("company=3&company=abc"), {
    ok: true,
    filters: { companyId: 3, gone: false },
  });
});

test("parseListQuery: a company that is not a positive integer is invalid_company", () => {
  for (const value of ["abc", "0", "-1", "1.5", "01", "1e3", "99999999999999999999"]) {
    assert.equal(errorCode(parse(`company=${value}`)), "invalid_company", value);
  }
});

test("parseListQuery: q is limited to 200 characters", () => {
  assert.equal(parse(`q=${"a".repeat(200)}`).ok, true);
  assert.equal(errorCode(parse(`q=${"a".repeat(201)}`)), "invalid_query");
});

test("parseListQuery: gone other than 1 or empty is invalid_gone", () => {
  for (const value of ["yes", "0", "true"]) {
    assert.equal(errorCode(parse(`gone=${value}`)), "invalid_gone", value);
  }
});

test("buildList: gone offers are left out unless gone is set", () => {
  const offers = [offer({ id: 1 }), offer({ id: 2, goneAt: "2026-12-02T08:00:00.000Z" })];
  const hidden = buildList(offers, undefined, noFilters, CRITERIA);
  assert.deepEqual(
    hidden.rows.map((row) => row.id),
    [1],
  );
  const shown = buildList(offers, undefined, { gone: true }, CRITERIA);
  assert.deepEqual(shown.rows.map((row) => [row.id, row.goneAt]).sort(), [
    [1, null],
    [2, "2026-12-02"],
  ]);
});

test("buildList: company and title filters combine", () => {
  const offers = [
    offer({ id: 1, companyId: 1, companyName: "n8n", title: "Backend Engineer" }),
    offer({ id: 2, companyId: 2, companyName: "Resend", title: "Backend Engineer" }),
    offer({ id: 3, companyId: 1, companyName: "n8n", title: "Product Designer" }),
  ];
  const result = buildList(
    offers,
    undefined,
    { companyId: 1, q: "backend", gone: false },
    CRITERIA,
  );
  assert.deepEqual(
    result.rows.map((row) => row.id),
    [1],
  );
});

test("buildList: title matching ignores case, including non-ASCII", () => {
  const result = buildList(
    [offer({ title: "Engineer, Zürich" })],
    undefined,
    {
      q: "zÜRICH",
      gone: false,
    },
    CRITERIA,
  );
  assert.equal(result.rows.length, 1);
  assert.equal(
    buildList([offer()], undefined, { q: "designer", gone: false }, CRITERIA).rows.length,
    0,
  );
});

test("buildList: unscored offers are ordered first seen descending, then company, then title", () => {
  const offers = [
    offer({
      id: 1,
      firstSeenAt: "2026-12-01T10:00:00.000Z",
      companyId: 9,
      companyName: "Zed",
      title: "A",
    }),
    offer({ id: 2, firstSeenAt: "2026-12-03T10:00:00.000Z", companyName: "Resend", title: "B" }),
    offer({ id: 3, firstSeenAt: "2026-12-03T10:00:00.000Z", companyName: "n8n", title: "Z" }),
    offer({ id: 4, firstSeenAt: "2026-12-03T10:00:00.000Z", companyName: "n8n", title: "A" }),
  ];
  assert.deepEqual(
    buildList(offers, undefined, noFilters, CRITERIA).rows.map((row) => row.id),
    [4, 3, 2, 1],
  );
});

test("buildList: an offer first seen exactly at the last scan start is new, a millisecond earlier is not", () => {
  const scan = "2026-12-03T10:00:00.000Z";
  const offers = [
    offer({ id: 1, firstSeenAt: "2026-12-03T10:00:00.000Z" }),
    offer({ id: 2, firstSeenAt: "2026-12-03T09:59:59.999Z" }),
    offer({ id: 3, firstSeenAt: "2026-12-03T10:00:00.001Z" }),
  ];
  const result = buildList(offers, scan, noFilters, CRITERIA);
  const isNew = Object.fromEntries(result.rows.map((row) => [row.id, row.isNew]));
  assert.deepEqual(isNew, { 1: true, 2: false, 3: true });
  assert.equal(result.newCount, 2);
  assert.equal(result.lastScan, scan);
});

test("buildList: with no scan no offer is new", () => {
  const result = buildList([offer()], undefined, noFilters, CRITERIA);
  assert.equal(result.rows[0]?.isNew, false);
  assert.equal(result.newCount, 0);
  assert.equal(result.lastScan, undefined);
});

test("buildList: counts cover the listed offers only", () => {
  const scan = "2026-12-03T10:00:00.000Z";
  const offers = [
    offer({ id: 1, firstSeenAt: "2026-12-03T10:00:00.000Z" }),
    offer({ id: 2, firstSeenAt: "2026-12-03T11:00:00.000Z", goneAt: "2026-12-03T12:00:00.000Z" }),
    offer({ id: 3, firstSeenAt: "2026-12-01T10:00:00.000Z" }),
  ];
  const result = buildList(offers, scan, noFilters, CRITERIA);
  assert.equal(result.shown, 2);
  assert.equal(result.newCount, 1);
});

test("buildList: row fields are formatted for the view", () => {
  const [row] = buildList(
    [
      offer({
        locations: '["Poland","Germany"]',
        compensation: "100k EUR",
        firstSeenAt: "2026-12-01T23:59:59.000Z",
      }),
    ],
    undefined,
    noFilters,
    CRITERIA,
  ).rows;
  assert.deepEqual(row, {
    id: 1,
    companyId: 1,
    companyName: "n8n",
    title: "Backend Engineer 1",
    locations: { shown: ["Poland", "Germany"], more: 0, full: "Poland, Germany" },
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
  });
});

test("buildList: postings of one role at one company collapse into the best-scored row", () => {
  const offers = [
    offer({ id: 1, companyId: 1, title: "Senior Engineer", score: score(3) }),
    offer({ id: 2, companyId: 1, title: "senior  engineer ", score: score(5) }),
    offer({ id: 3, companyId: 1, title: "Senior Engineer", score: null }),
    offer({ id: 4, title: "Senior Engineer", companyId: 2, companyName: "Acme" }),
    offer({ id: 5, companyId: 3, title: "Staff Engineer" }),
  ];
  const result = buildList(offers, undefined, noFilters, CRITERIA);
  const rows = result.rows.map((row) => [row.id, row.otherPostings]);
  assert.deepEqual(rows, [
    [2, 2],
    [4, 0],
    [5, 0],
  ]);
  assert.equal(result.shown, 3);
});

test("buildList: postings hidden by another filter are not counted as other postings", () => {
  const offers = [
    offer({ id: 1, companyId: 1, title: "Senior Engineer" }),
    offer({ id: 2, companyId: 1, title: "Senior Engineer", goneAt: "2026-12-02T08:00:00.000Z" }),
    offer({ id: 3, companyId: 1, title: "Senior Engineer", verdict: "reject" }),
  ];
  const rows = buildList(offers, undefined, noFilters, CRITERIA).rows;
  assert.deepEqual(
    rows.map((row) => [row.id, row.otherPostings]),
    [[1, 0]],
  );
});

test("buildList: offers of one company are grouped under its best-ranked offer", () => {
  const scan = "2026-12-03T10:00:00.000Z";
  const offers = [
    offer({ id: 1, companyId: 1, title: "Backend", score: score(3) }),
    offer({ id: 2, companyId: 1, title: "Frontend", score: score(5) }),
    offer({ id: 3, companyId: 1, title: "Fullstack", firstSeenAt: scan }),
    offer({ id: 4, companyId: 2, title: "Backend", score: score(4) }),
  ];
  const result = buildList(offers, scan, noFilters, CRITERIA);
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.sameCompany.map((o) => o.id)]),
    [
      [2, [1, 3]],
      [4, []],
    ],
  );
  assert.deepEqual(result.rows[0]?.sameCompany[1], {
    id: 3,
    title: "Fullstack",
    score: null,
    isNew: true,
    otherPostings: 0,
  });
  assert.equal(result.shown, 4);
  assert.equal(result.newCount, 1);
});

test("buildList: with a company filter its offers are listed one per row", () => {
  const offers = [
    offer({ id: 1, companyId: 1, title: "Backend" }),
    offer({ id: 2, companyId: 1, title: "Frontend" }),
  ];
  const rows = buildList(offers, undefined, { gone: false, companyId: 1 }, CRITERIA).rows;
  assert.deepEqual(
    rows.map((row) => [row.id, row.sameCompany.length]),
    [
      [1, 0],
      [2, 0],
    ],
  );
});

test("buildList: locations that are not a JSON array of strings become a dash", () => {
  for (const locations of ["not json", '{"a":1}', '["ok", 2]', "[]", '"Remote"', "null"]) {
    const [row] = buildList([offer({ locations })], undefined, noFilters, CRITERIA).rows;
    assert.deepEqual(row?.locations, { shown: ["-"], more: 0, full: "-" }, locations);
  }
});

test("postingLink: returns an https URL", () => {
  assert.equal(postingLink("https://jobs.ashbyhq.com/n8n/123"), "https://jobs.ashbyhq.com/n8n/123");
});

test("postingLink: everything else is null", () => {
  for (const url of [
    "http://example.com/a",
    "javascript:alert(1)",
    "/offers/1",
    "not a url",
    "",
    "ftp://x.test/",
  ]) {
    assert.equal(postingLink(url), null, url);
  }
});

test("parseListQuery: disqualified=1 is returned, empty means unset", () => {
  assert.deepEqual(parse("disqualified=1"), {
    ok: true,
    filters: { gone: false, disqualified: true },
  });
  assert.deepEqual(parse("disqualified="), { ok: true, filters: { gone: false } });
});

test("parseListQuery: disqualified other than 1 or empty is invalid_disqualified", () => {
  for (const value of ["yes", "0", "true"]) {
    assert.equal(errorCode(parse(`disqualified=${value}`)), "invalid_disqualified", value);
  }
});

test("buildList: sorted by weighted score, unscored after scored, newest first within equal scores", () => {
  const offers = [
    offer({ id: 1, firstSeenAt: "2026-12-01T10:00:00.000Z", score: score(3) }),
    offer({ id: 2, firstSeenAt: "2026-12-01T10:00:00.000Z", score: score(5) }),
    offer({ id: 3, firstSeenAt: "2026-12-03T10:00:00.000Z", score: null }),
    offer({ id: 4, firstSeenAt: "2026-12-02T10:00:00.000Z", score: score(3) }),
  ];
  const rows = buildList(offers, undefined, noFilters, CRITERIA).rows;
  assert.deepEqual(
    rows.map((row) => [row.id, row.score]),
    [
      [2, 100],
      [4, 60],
      [1, 60],
      [3, null],
    ],
  );
});

test("buildList: changed weights change the weighted score", () => {
  const ratings = {
    growth: 5,
    stack: 1,
    salary: 1,
    stability: 1,
    remote_culture: 1,
    product_interest: 1,
  };
  const row = offer({ score: { ratings, disqualifiers: [] } });
  const heavier: Record<string, number> = { growth: 75, stack: 0, salary: 0, stability: 5 };
  const growthHeavy = CRITERIA.map((c) => ({ ...c, weight: heavier[c.key] ?? c.weight }));
  assert.equal(buildList([row], undefined, noFilters, CRITERIA).rows[0]?.score, 40);
  assert.equal(buildList([row], undefined, noFilters, growthHeavy).rows[0]?.score, 80);
});

test("buildList: a score lacking a configured criterion has no weighted score and sorts as unscored", () => {
  const full = score(1);
  const partial = score(5);
  assert.ok(full !== null && partial !== null);
  const ratings = Object.fromEntries(
    Object.entries(partial.ratings).filter(([key]) => key !== "stability"),
  );
  const rows = buildList(
    [
      offer({ id: 1, companyId: 1, score: { ratings, disqualifiers: [] } }),
      offer({ id: 2, companyId: 2, score: full }),
    ],
    undefined,
    { gone: false, disqualified: true },
    CRITERIA,
  ).rows;
  assert.deepEqual(
    rows.map((row) => [row.id, row.score]),
    [
      [2, 20],
      [1, null],
    ],
  );
});

test("buildList: disqualified offers are hidden unless disqualified is set, then marked", () => {
  const offers = [
    offer({ id: 1, score: score(4) }),
    offer({ id: 2, score: score(5, ["intermediary"]) }),
  ];
  assert.deepEqual(
    buildList(offers, undefined, noFilters, CRITERIA).rows.map((row) => row.id),
    [1],
  );
  const shown = buildList(offers, undefined, { gone: false, disqualified: true }, CRITERIA);
  assert.deepEqual(
    shown.rows.map((row) => [row.id, row.disqualifiers]),
    [
      [2, ["intermediary"]],
      [1, []],
    ],
  );
  assert.equal(shown.shown, 2);
});

test("buildList: a stack rated 1 with no disqualifiers is listed and not marked", () => {
  const base = score(4);
  assert.ok(base !== null);
  const offers = [
    offer({ id: 1, companyId: 1, score: { ...base, ratings: { ...base.ratings, stack: 1 } } }),
    offer({ id: 2, companyId: 2, score: score(4, ["travel"]) }),
  ];
  const rows = buildList(offers, undefined, noFilters, CRITERIA).rows;
  assert.deepEqual(
    rows.map((row) => [row.id, row.disqualifiers]),
    [[1, []]],
  );
});

test("buildList: the disqualified filter combines with the company filter", () => {
  const offers = [
    offer({ id: 1, companyId: 1, score: score(5, ["travel"]) }),
    offer({ id: 2, companyId: 2, score: score(5, ["travel"]) }),
  ];
  const rows = buildList(
    offers,
    undefined,
    { companyId: 2, gone: false, disqualified: true },
    CRITERIA,
  ).rows;
  assert.deepEqual(
    rows.map((row) => row.id),
    [2],
  );
});

// Status filter and tracking form.

test("parseListQuery: each status is returned, empty means unset", () => {
  for (const status of STATUSES) {
    assert.deepEqual(parse(`status=${status}`), { ok: true, filters: { gone: false, status } });
  }
  assert.deepEqual(parse("status="), { ok: true, filters: { gone: false } });
});

test("parseListQuery: an unknown status is invalid_status", () => {
  for (const value of ["done", "Applied", "new ", "1"]) {
    assert.equal(errorCode(parse(`status=${encodeURIComponent(value)}`)), "invalid_status", value);
  }
});

const TRACKED = [
  offer({ id: 1, status: "new" }),
  offer({ id: 2, status: "interesting" }),
  offer({ id: 3, status: "applied" }),
  offer({ id: 4, status: "rejected" }),
];

test("buildList: without a status filter rejected offers are hidden, each row has its status", () => {
  const rows = buildList(TRACKED, undefined, noFilters, CRITERIA).rows;
  assert.deepEqual(rows.map((row) => [row.id, row.status]).sort(), [
    [1, "new"],
    [2, "interesting"],
    [3, "applied"],
  ]);
});

test("buildList: a status filter shows only that status", () => {
  for (const [index, status] of STATUSES.entries()) {
    const rows = buildList(TRACKED, undefined, { gone: false, status }, CRITERIA).rows;
    assert.deepEqual(
      rows.map((row) => row.id),
      [index + 1],
      status,
    );
  }
});

test("buildList: the status filter combines with company, q, gone and disqualified", () => {
  const offers = [
    offer({ id: 1, status: "applied", companyId: 1, title: "Backend Engineer" }),
    offer({ id: 2, status: "applied", companyId: 2, title: "Backend Engineer" }),
    offer({ id: 3, status: "applied", companyId: 1, title: "Designer" }),
    offer({ id: 4, status: "applied", goneAt: "2026-12-02T08:00:00.000Z" }),
    offer({ id: 5, status: "applied", score: score(5, ["travel"]) }),
    offer({ id: 6, status: "new", companyId: 1, title: "Backend Engineer" }),
  ];
  // Offers grouped under their company's row are listed too.
  const ids = (filters: Parameters<typeof buildList>[2]) =>
    buildList(offers, undefined, filters, CRITERIA)
      .rows.flatMap((row) => [row.id, ...row.sameCompany.map((o) => o.id)])
      .sort();
  assert.deepEqual(ids({ gone: false, status: "applied" }), [1, 2, 3]);
  assert.deepEqual(ids({ gone: false, status: "applied", companyId: 1 }), [1, 3]);
  assert.deepEqual(ids({ gone: false, status: "applied", q: "backend" }), [1, 2]);
  assert.deepEqual(ids({ gone: true, status: "applied" }), [1, 2, 3, 4]);
  assert.deepEqual(ids({ gone: false, status: "applied", disqualified: true }), [1, 2, 3, 5]);
});

function tracking(query: string) {
  return parseTrackingForm(new URLSearchParams(query));
}

test("parseTrackingForm: a valid status and note pass, extra fields are ignored", () => {
  assert.deepEqual(tracking("status=applied&note=Sent+CV&token=abc&x=1"), {
    ok: true,
    status: "applied",
    note: "Sent CV",
  });
  for (const status of STATUSES) {
    assert.deepEqual(tracking(`status=${status}&note=`), { ok: true, status, note: "" });
  }
});

test("parseTrackingForm: CR LF becomes LF", () => {
  assert.deepEqual(tracking("status=new&note=one%0D%0Atwo%0D%0A"), {
    ok: true,
    status: "new",
    note: "one\ntwo\n",
  });
});

test("parseTrackingForm: a missing or unknown status is invalid_status", () => {
  for (const query of ["note=x", "status=&note=x", "status=done&note=x", "status=Applied&note=x"]) {
    const result = tracking(query);
    assert.equal(result.ok ? undefined : result.code, "invalid_status", query);
  }
});

test("parseTrackingForm: a missing note or one over 4000 characters is invalid_note", () => {
  const long = "a".repeat(4001);
  // 4000 CR LF pairs and one more character: 8001 characters as sent, 4001 after the change.
  const lines = "%0D%0A".repeat(4000);
  for (const query of ["status=new", `status=new&note=${long}`, `status=new&note=${lines}a`]) {
    const result = tracking(query);
    assert.equal(result.ok ? undefined : result.code, "invalid_note", query.slice(0, 20));
  }
  assert.deepEqual(tracking(`status=new&note=${"a".repeat(4000)}`), {
    ok: true,
    status: "new",
    note: "a".repeat(4000),
  });
  const crlf = tracking(`status=new&note=${lines}`);
  assert.equal(crlf.ok && crlf.note.length, 4000);
});

// Hard filter verdict.

test("parseListQuery: filtered=1 is returned, empty means unset", () => {
  assert.deepEqual(parse("filtered=1"), { ok: true, filters: { gone: false, filtered: true } });
  assert.deepEqual(parse("filtered="), { ok: true, filters: { gone: false } });
});

test("parseListQuery: filtered other than 1 or empty is invalid_filtered", () => {
  for (const value of ["true", "yes", "0"]) {
    assert.equal(errorCode(parse(`filtered=${value}`)), "invalid_filtered", value);
  }
});

const REJECTED_REASONS = [
  { rule: "remote", outcome: "reject", detail: "Hybrid" },
  { rule: "salary", outcome: "reject", detail: "60000 EUR/year below 70000" },
] as const;

const VERDICTS = [
  offer({ id: 1, verdict: "pass" }),
  offer({ id: 2, verdict: "reject", filterReasons: [...REJECTED_REASONS] }),
  offer({ id: 3, verdict: null }),
];

test("buildList: rejected offers are hidden and counted, offers with no verdict are listed", () => {
  const view = buildList(VERDICTS, undefined, noFilters, CRITERIA);
  assert.deepEqual(view.rows.map((row) => row.id).sort(), [1, 3]);
  assert.equal(view.shown, 2);
  assert.equal(view.hiddenByFilter, 1);
});

test("buildList: with filtered every offer is listed with its verdict and reasons, none counted hidden", () => {
  const view = buildList(VERDICTS, undefined, { gone: false, filtered: true }, CRITERIA);
  assert.deepEqual(view.rows.map((row) => [row.id, row.verdict, row.filterReasons]).sort(), [
    [1, "pass", []],
    [2, "reject", REJECTED_REASONS],
    [3, null, []],
  ]);
  assert.equal(view.shown, 3);
  assert.equal(view.hiddenByFilter, 0);
});

test("buildList: a passing offer keeps its unknown reasons", () => {
  const reasons = [{ rule: "salary", outcome: "unknown", detail: "no salary" }] as const;
  const [row] = buildList(
    [offer({ filterReasons: [...reasons] })],
    undefined,
    noFilters,
    CRITERIA,
  ).rows;
  assert.deepEqual(row?.filterReasons, reasons);
});

test("buildList: the hidden count covers only rejected offers every other filter lists", () => {
  const rejected = (overrides: Partial<OfferListRow>) =>
    offer({ verdict: "reject", filterReasons: [...REJECTED_REASONS], ...overrides });
  const offers = [
    rejected({ id: 1, companyId: 1, title: "Backend Engineer" }),
    rejected({ id: 2, companyId: 2, title: "Backend Engineer" }),
    rejected({ id: 3, companyId: 1, title: "Designer" }),
    rejected({ id: 4, companyId: 1, goneAt: "2026-12-02T08:00:00.000Z" }),
    rejected({ id: 5, companyId: 1, score: score(5, ["travel"]) }),
    rejected({ id: 6, companyId: 1, status: "applied" }),
    rejected({ id: 7, companyId: 1, status: "rejected" }),
    offer({ id: 8, companyId: 1 }),
  ];
  const hidden = (filters: Parameters<typeof buildList>[2]) =>
    buildList(offers, undefined, filters, CRITERIA).hiddenByFilter;
  assert.equal(hidden(noFilters), 4);
  assert.equal(hidden({ gone: false, companyId: 2 }), 1);
  assert.equal(hidden({ gone: false, q: "designer" }), 1);
  assert.equal(hidden({ gone: true }), 5);
  assert.equal(hidden({ gone: false, disqualified: true }), 5);
  assert.equal(hidden({ gone: false, status: "applied" }), 1);
  assert.equal(hidden({ gone: false, status: "rejected" }), 1);
  assert.equal(hidden({ gone: false, filtered: true }), 0);
});

test("buildList: showing rejected offers keeps the order", () => {
  const offers = [
    offer({ id: 1, score: score(3) }),
    offer({ id: 2, score: score(5), verdict: "reject" }),
    offer({ id: 3, score: null, verdict: "reject", firstSeenAt: "2026-12-03T10:00:00.000Z" }),
    offer({ id: 4, score: null }),
  ];
  const ids = (filters: Parameters<typeof buildList>[2]) =>
    buildList(offers, undefined, filters, CRITERIA).rows.map((row) => row.id);
  assert.deepEqual(ids(noFilters), [1, 4]);
  assert.deepEqual(ids({ gone: false, filtered: true }), [2, 1, 3, 4]);
});

// Shortened locations and the posting label.

test("shortLocations: items split at ; and shortened to two plus a count", () => {
  assert.deepEqual(shortLocations('["Cyprus; Finland; Ireland; Malta", "Poland"]'), {
    shown: ["Cyprus", "Finland"],
    more: 3,
    full: "Cyprus; Finland; Ireland; Malta, Poland",
  });
});

test("shortLocations: a short list is kept with no more", () => {
  assert.deepEqual(shortLocations('["Remote - Europe"]'), {
    shown: ["Remote - Europe"],
    more: 0,
    full: "Remote - Europe",
  });
});

test("shortLocations: empty parts are dropped and parts are trimmed", () => {
  assert.deepEqual(shortLocations('[" Poland ;; ", "  ", "Germany"]'), {
    shown: ["Poland", "Germany"],
    more: 0,
    full: " Poland ;; ,   , Germany",
  });
  assert.deepEqual(shortLocations('["; "]'), { shown: ["-"], more: 0, full: "; " });
});

test("shortLocations: a location over 40 code points is cut to 40 with an ellipsis, never inside a code point", () => {
  const forty = "a".repeat(38) + "🌍" + "b";
  const long = forty + "c";
  const [cut] = shortLocations(JSON.stringify([long])).shown;
  assert.equal(cut, "a".repeat(38) + "🌍" + "…");
  assert.equal(Array.from(cut).length, 40);
  assert.deepEqual(shortLocations(JSON.stringify([forty])).shown, [forty]);
});

test("shortLocations: anything that is not a list of strings gives a dash", () => {
  for (const stored of ["not json", '{"a":1}', '["ok", 2]', "[]", '"Remote"', "null"]) {
    assert.deepEqual(shortLocations(stored), { shown: ["-"], more: 0, full: "-" }, stored);
  }
});

test("atsLabel: each supported ATS has its name, anything else is Posting", () => {
  assert.equal(atsLabel("ashby"), "Ashby");
  assert.equal(atsLabel("greenhouse"), "Greenhouse");
  assert.equal(atsLabel("lever"), "Lever");
  assert.equal(atsLabel("workable"), "Workable");
  assert.equal(atsLabel("recruitee"), "Posting");
  assert.equal(atsLabel("toString"), "Posting");
});

test("ruleNames: rule names of one outcome, deduplicated, in stored order", () => {
  const reasons = [
    { rule: "salary", outcome: "reject" as const, detail: "60000 EUR/year below 70000" },
    { rule: "remote", outcome: "reject" as const, detail: "on-site" },
    { rule: "level", outcome: "unknown" as const, detail: "no level in the title" },
    { rule: "salary", outcome: "reject" as const, detail: "again" },
  ];
  assert.deepEqual(ruleNames(reasons, "reject"), ["salary", "remote"]);
  assert.deepEqual(ruleNames(reasons, "unknown"), ["level"]);
  assert.deepEqual(ruleNames([], "reject"), []);
});
