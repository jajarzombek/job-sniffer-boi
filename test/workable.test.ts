import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fetchOffers } from "../src/ats/workable.ts";
import { UnexpectedShapeError } from "../src/ats/shape.ts";
import { createFixtureFetchText, type FetchText } from "../src/fetch.ts";

const fixturesDir = path.join(import.meta.dirname, "fixtures");
const fixtureFetchText = createFixtureFetchText(fixturesDir);

function bodyFetchText(body: unknown): FetchText {
  return () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body));
}

function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shortcode: "ABC123DEF4",
    title: "Backend Engineer",
    url: "https://apply.workable.com/j/ABC123DEF4",
    ...overrides,
  };
}

async function readOne(overrides: Record<string, unknown> = {}) {
  const offers = await fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job(overrides)] }));
  assert.equal(offers.length, 1);
  const [offer] = offers;
  assert.ok(offer);
  return offer;
}

describe("recorded Workable fixtures", () => {
  const dir = path.join(fixturesDir, "workable");

  test("both fixtures are valid JSON", () => {
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ["broken-shape.json", "huggingface.json"]);
    for (const file of files) {
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")));
    }
  });

  test("the Hugging Face board maps to offers", async () => {
    const offers = await fetchOffers({ slug: "huggingface" }, fixtureFetchText);

    assert.equal(offers.length, 3);
    const [first, hiddenOnly, noCity] = offers;
    assert.ok(first && hiddenOnly && noCity);
    assert.equal(first.ats, "workable");
    assert.equal(first.atsId, "81B46579FE");
    assert.equal(first.title, "Open-Source Machine Learning Engineer - EMEA Remote");
    assert.equal(first.url, "https://apply.workable.com/j/81B46579FE");
    assert.equal(first.department, "Open Source");
    assert.equal(first.team, null);
    assert.equal(first.employmentType, "Full-time");
    assert.equal(first.workplaceType, null);
    assert.equal(first.isRemote, true);
    assert.equal(first.publishedAt, "2026-05-29");
    assert.equal(first.compensation, null);
    assert.deepEqual(first.locations, ["Paris, Île-de-France, France"]);
    assert.ok(first.description?.includes("machine learning libraries & interact"));
    assert.ok(first.description?.includes("Requirements\n- Experience with Python."));
    assert.ok(!/[<>]|&amp;/.test(first.description ?? ""));

    assert.deepEqual(hiddenOnly.locations, []);
    assert.deepEqual(noCity.locations, ["United States"]);
  });

  test("the broken fixture fails with the response shape", async () => {
    await assert.rejects(
      fetchOffers({ slug: "broken-shape" }, fixtureFetchText),
      UnexpectedShapeError,
    );
  });
});

describe("request", () => {
  test("sends exactly one request to the widget URL with details", async () => {
    const urls: string[] = [];
    const fetchText: FetchText = (url) => {
      urls.push(url);
      return Promise.resolve(JSON.stringify({ jobs: [job(), job({ shortcode: "X" })] }));
    };

    const offers = await fetchOffers({ slug: "a b" }, fetchText);

    assert.equal(offers.length, 2);
    assert.deepEqual(urls, [
      "https://apply.workable.com/api/v1/widget/accounts/a%20b?details=true",
    ]);
  });
});

describe("mapping", () => {
  test("telecommuting true and false give isRemote true and false, anything else null", async () => {
    assert.equal((await readOne({ telecommuting: true })).isRemote, true);
    assert.equal((await readOne({ telecommuting: false })).isRemote, false);
    assert.equal((await readOne()).isRemote, null);
    assert.equal((await readOne({ telecommuting: "yes" })).isRemote, null);
  });

  test("department, employment type and published_on map onto the offer", async () => {
    const offer = await readOne({
      department: "Eng",
      employment_type: "Full-time",
      published_on: "2026-01-02",
    });

    assert.equal(offer.department, "Eng");
    assert.equal(offer.employmentType, "Full-time");
    assert.equal(offer.publishedAt, "2026-01-02");
  });

  test("a hidden location is left out and the visible one keeps its order", async () => {
    const offer = await readOne({
      locations: [
        { city: "Warsaw", region: "Mazovia", country: "Poland", hidden: false },
        { city: "Berlin", region: null, country: "Germany", hidden: true },
        { country: "Spain" },
      ],
    });

    assert.deepEqual(offer.locations, ["Warsaw, Mazovia, Poland", "Spain"]);
  });

  test("a job without a locations array uses city, state and country", async () => {
    const offer = await readOne({ city: "Oslo", state: "", country: "Norway" });

    assert.deepEqual(offer.locations, ["Oslo, Norway"]);
  });

  test("an empty locations array stays empty and does not fall back", async () => {
    const offer = await readOne({ locations: [], city: "Oslo", country: "Norway" });

    assert.deepEqual(offer.locations, []);
  });

  test("compensation is always null", async () => {
    const offer = await readOne({ salary: { salary_from: 1, salary_to: 2 } });

    assert.equal(offer.compensation, null);
  });

  test("description becomes plain text and a missing one is null", async () => {
    const offer = await readOne({ description: "<p>A &amp; B</p><ul><li>One</li></ul>" });

    assert.equal(offer.description, "A & B\n- One");
    assert.equal((await readOne()).description, null);
    assert.equal((await readOne({ description: "<p></p>" })).description, null);
  });

  test("missing optional fields become null or empty", async () => {
    const offer = await readOne();

    assert.equal(offer.department, null);
    assert.equal(offer.employmentType, null);
    assert.equal(offer.publishedAt, null);
    assert.deepEqual(offer.locations, []);
  });

  test("an empty board gives no offers", async () => {
    assert.deepEqual(await fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [] })), []);
  });
});

describe("unexpected shapes", () => {
  const cases: [string, unknown][] = [
    ["not JSON", "<html>"],
    ["an array body", []],
    ["no jobs", {}],
    ["jobs not an array", { jobs: {} }],
    ["a job that is not an object", { jobs: ["x"] }],
    ["a job without shortcode", { jobs: [{ title: "T", url: "https://apply.workable.com/j/X" }] }],
    ["a job without title", { jobs: [{ shortcode: "X", url: "https://apply.workable.com/j/X" }] }],
    ["an http URL", { jobs: [job({ url: "http://apply.workable.com/j/ABC123DEF4" })] }],
    ["a job without url", { jobs: [{ shortcode: "X", title: "T" }] }],
  ];
  for (const [name, body] of cases) {
    test(name, async () => {
      await assert.rejects(
        fetchOffers({ slug: "acme" }, bodyFetchText(body)),
        UnexpectedShapeError,
      );
    });
  }
});
