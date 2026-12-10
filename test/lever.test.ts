import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fetchOffers } from "../src/ats/lever.ts";
import { UnexpectedShapeError } from "../src/ats/shape.ts";
import { createFixtureFetchText, type FetchText } from "../src/fetch.ts";
import { parseCompensation } from "../src/filter.ts";

const fixturesDir = path.join(import.meta.dirname, "fixtures");
const fixtureFetchText = createFixtureFetchText(fixturesDir);

function bodyFetchText(body: unknown): FetchText {
  return () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body));
}

function posting(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    text: "Backend Engineer",
    hostedUrl: "https://jobs.lever.co/acme/11111111-1111-4111-8111-111111111111",
    categories: { location: "Warsaw, Poland" },
    ...overrides,
  };
}

async function readOne(overrides: Record<string, unknown> = {}) {
  const offers = await fetchOffers({ slug: "acme" }, bodyFetchText([posting(overrides)]));
  assert.equal(offers.length, 1);
  const [offer] = offers;
  assert.ok(offer);
  return offer;
}

const salary = (interval: string, min: number, max: number, currency: string) => ({
  salaryRange: { currency, interval, min, max },
});

describe("recorded Lever fixtures", () => {
  const dir = path.join(fixturesDir, "lever");

  test("both fixtures are valid JSON", () => {
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ["broken-shape.json", "spotify.json"]);
    for (const file of files) {
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")));
    }
  });

  test("the Spotify board maps to offers", async () => {
    const offers = await fetchOffers({ slug: "spotify" }, fixtureFetchText);

    assert.equal(offers.length, 3);
    const [remote, hybrid, paid] = offers;
    assert.ok(remote && hybrid && paid);
    assert.equal(remote.ats, "lever");
    assert.equal(remote.atsId, "cf13d272-92ac-407d-89bf-7f20d20f7961");
    assert.equal(remote.title, "Account Executive - Enterprise, Spotify Technology");
    assert.equal(remote.url, "https://jobs.lever.co/spotify/cf13d272-92ac-407d-89bf-7f20d20f7961");
    assert.equal(remote.workplaceType, "Remote");
    assert.equal(remote.isRemote, null);
    assert.deepEqual(remote.locations, ["New York, NY", "San Francisco, CA"]);
    assert.equal(remote.department, "Operations and Business Support");
    assert.equal(remote.team, "Platform");
    assert.equal(remote.employmentType, "Permanent");
    assert.equal(remote.publishedAt, new Date(1792767393133).toISOString());
    assert.equal(remote.compensation, null);
    assert.ok(remote.description?.startsWith("Spotify Technology is our business-to-business"));
    assert.ok(remote.description?.includes("What You'll Do\n- Identify and pursue"));
    assert.ok(!/[<>]/.test(remote.description ?? ""));

    assert.equal(hybrid.workplaceType, "Hybrid");

    assert.equal(paid.compensation, "USD 75645 – 94556");
    assert.equal(paid.employmentType, null);
  });

  test("the broken fixture fails with the response shape", async () => {
    await assert.rejects(
      fetchOffers({ slug: "broken-shape" }, fixtureFetchText),
      UnexpectedShapeError,
    );
  });
});

describe("request", () => {
  test("sends exactly one request to the postings URL in JSON mode", async () => {
    const urls: string[] = [];
    const fetchText: FetchText = (url) => {
      urls.push(url);
      return Promise.resolve(JSON.stringify([posting(), posting({ id: "x" })]));
    };

    const offers = await fetchOffers({ slug: "a b" }, fetchText);

    assert.equal(offers.length, 2);
    assert.deepEqual(urls, ["https://api.lever.co/v0/postings/a%20b?mode=json"]);
  });
});

describe("mapping", () => {
  test("categories map onto the offer", async () => {
    const offer = await readOne({
      categories: {
        location: "Warsaw",
        team: "Platform",
        department: "Eng",
        commitment: "Full-time",
      },
    });

    assert.equal(offer.department, "Eng");
    assert.equal(offer.team, "Platform");
    assert.equal(offer.employmentType, "Full-time");
    assert.equal(offer.isRemote, null);
  });

  test("locations are the location then allLocations, deduplicated case-insensitively", async () => {
    const offer = await readOne({
      categories: {
        location: " Remote, Poland ",
        allLocations: ["remote, poland", "Berlin", "Berlin", 3],
      },
    });

    assert.deepEqual(offer.locations, ["Remote, Poland", "Berlin"]);
  });

  test("createdAt becomes ISO 8601 and a bad value gives null", async () => {
    assert.equal(
      (await readOne({ createdAt: 1767323045000 })).publishedAt,
      "2026-01-02T03:04:05.000Z",
    );
    assert.equal((await readOne({ createdAt: "yesterday" })).publishedAt, null);
    assert.equal((await readOne({ createdAt: 1e20 })).publishedAt, null);
    assert.equal((await readOne()).publishedAt, null);
  });

  test("missing optional fields become null or empty", async () => {
    const offer = await readOne({ categories: undefined, lists: "x" });

    assert.deepEqual(offer.locations, []);
    assert.equal(offer.department, null);
    assert.equal(offer.team, null);
    assert.equal(offer.employmentType, null);
    assert.equal(offer.description, null);
    assert.equal(offer.compensation, null);
  });

  test("the description joins the plain text, each list and the closing text", async () => {
    const offer = await readOne({
      descriptionPlain: "About us.",
      lists: [
        { text: "What you do", content: "<ul><li>Build &amp; ship</li><li>Review</li></ul>" },
        { text: "Who you are", content: "<li>Curious</li>" },
        { text: 5, content: 5 },
      ],
      additionalPlain: "Equal opportunity.",
    });

    assert.equal(
      offer.description,
      "About us.\n\nWhat you do\n- Build & ship\n- Review\n\nWho you are\n- Curious\n\nEqual opportunity.",
    );
  });

  test("empty description parts are left out", async () => {
    const offer = await readOne({ descriptionPlain: "", additionalPlain: "Only this." });

    assert.equal(offer.description, "Only this.");
  });
});

describe("workplace type", () => {
  test("remote, hybrid and onsite map to the Ashby spellings", async () => {
    assert.equal((await readOne({ workplaceType: "remote" })).workplaceType, "Remote");
    assert.equal((await readOne({ workplaceType: "hybrid" })).workplaceType, "Hybrid");
    assert.equal((await readOne({ workplaceType: "onsite" })).workplaceType, "OnSite");
  });

  test("unspecified, empty, unknown and missing values give null, never passed through", async () => {
    for (const workplaceType of ["unspecified", "", "office", "constructor", 3, undefined]) {
      assert.equal((await readOne({ workplaceType })).workplaceType, null, String(workplaceType));
    }
  });
});

describe("compensation", () => {
  test("a yearly range is read as a year", async () => {
    const offer = await readOne(salary("per-year-salary", 90000, 120000, "EUR"));

    assert.equal(offer.compensation, "EUR 90000 – 120000");
    assert.deepEqual(parseCompensation(offer.compensation), {
      currency: "EUR",
      upper: 120000,
      period: "year",
    });
  });

  test("an hourly range is read as an hour", async () => {
    const offer = await readOne(salary("per-hour-wage", 45, 50, "EUR"));

    assert.equal(offer.compensation, "EUR 45 – 50 per hour");
    assert.deepEqual(parseCompensation(offer.compensation), {
      currency: "EUR",
      upper: 50,
      period: "hour",
    });
  });

  test("a monthly range is read as a month", async () => {
    const offer = await readOne(salary("per-month-salary", 20000, 25000, "PLN"));

    assert.equal(offer.compensation, "PLN 20000 – 25000 per month");
    assert.deepEqual(parseCompensation(offer.compensation), {
      currency: "PLN",
      upper: 25000,
      period: "month",
    });
  });

  test("a day, week or unknown interval gives null", async () => {
    for (const interval of ["per-day-wage", "per-week-wage", "per-century", ""]) {
      assert.equal((await readOne(salary(interval, 1, 2, "EUR"))).compensation, null, interval);
    }
  });

  test("a missing bound uses the other one alone", async () => {
    assert.equal(
      (
        await readOne({
          salaryRange: { currency: "EUR", interval: "per-year-salary", max: 120000 },
        })
      ).compensation,
      "EUR 120000",
    );
    assert.equal(
      (await readOne({ salaryRange: { currency: "EUR", interval: "per-hour-wage", min: 45.5 } }))
        .compensation,
      "EUR 45.5 per hour",
    );
  });

  test("a range without a currency or amounts, or of the wrong type, gives null", async () => {
    assert.equal(
      (await readOne({ salaryRange: { interval: "per-year-salary", min: 1, max: 2 } }))
        .compensation,
      null,
    );
    assert.equal(
      (await readOne({ salaryRange: { currency: "EUR", interval: "per-year-salary" } }))
        .compensation,
      null,
    );
    assert.equal((await readOne({ salaryRange: "x" })).compensation, null);
    assert.equal((await readOne()).compensation, null);
  });
});

describe("shape checks", () => {
  const fetchBody = (body: unknown) => fetchOffers({ slug: "acme" }, bodyFetchText(body));

  test("a body that is not JSON or not an array fails", async () => {
    await assert.rejects(fetchBody("<html>"), UnexpectedShapeError);
    await assert.rejects(fetchBody({ ok: false }), /body must be an array/);
    await assert.rejects(fetchBody("null"), UnexpectedShapeError);
  });

  test("a posting that is not an object fails naming the path", async () => {
    await assert.rejects(fetchBody([posting(), 5]), /\[1\] must be an object/);
  });

  test("a posting without id fails naming the path", async () => {
    await assert.rejects(
      fetchBody([posting({ id: undefined })]),
      new UnexpectedShapeError("postings[0].id must be a string"),
    );
  });

  test("a posting without text fails naming the path", async () => {
    await assert.rejects(
      fetchBody([posting(), posting({ text: 5 })]),
      new UnexpectedShapeError("postings[1].text must be a string"),
    );
  });

  test("an http URL fails naming the path", async () => {
    await assert.rejects(
      fetchBody([posting({ hostedUrl: "http://jobs.lever.co/acme/1" })]),
      new UnexpectedShapeError("postings[0].hostedUrl must be an https URL"),
    );
  });

  test("an empty list is no offers", async () => {
    assert.deepEqual(await fetchBody([]), []);
  });
});
