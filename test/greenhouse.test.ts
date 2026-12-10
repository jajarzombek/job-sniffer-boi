import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fetchOffers } from "../src/ats/greenhouse.ts";
import { UnexpectedShapeError } from "../src/ats/shape.ts";
import { createFixtureFetchText, type FetchText } from "../src/fetch.ts";
import { parseCompensation } from "../src/filter.ts";

const fixturesDir = path.join(import.meta.dirname, "fixtures");
const fixtureFetchText = createFixtureFetchText(fixturesDir);

function bodyFetchText(body: unknown): FetchText {
  return () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body));
}

function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 101,
    title: "Backend Engineer",
    absolute_url: "https://job-boards.greenhouse.io/acme/jobs/101",
    location: { name: "Warsaw, Poland" },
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

describe("recorded Greenhouse fixtures", () => {
  const dir = path.join(fixturesDir, "greenhouse");

  test("both fixtures are valid JSON", () => {
    const files = fs.readdirSync(dir).sort();
    assert.deepEqual(files, ["broken-shape.json", "gitlab.json"]);
    for (const file of files) {
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")));
    }
  });

  test("the GitLab board maps to offers", async () => {
    const offers = await fetchOffers({ slug: "gitlab" }, fixtureFetchText);

    assert.equal(offers.length, 3);
    const [remote, bangalore, paid] = offers;
    assert.ok(remote && bangalore && paid);
    assert.equal(remote.ats, "greenhouse");
    assert.equal(remote.atsId, "8773028002");
    assert.equal(remote.title, "Intermediate Backend Engineer, Pipeline Authoring");
    assert.equal(remote.url, "https://job-boards.greenhouse.io/gitlab/jobs/8773028002");
    assert.deepEqual(remote.locations, ["Remote, Spain", "EMEA"]);
    assert.equal(remote.department, "DevOps Engineering");
    assert.equal(remote.isRemote, true);
    assert.equal(remote.publishedAt, "2026-09-09T10:16:04-04:00");
    assert.equal(remote.compensation, null);
    assert.ok(remote.description?.startsWith("GitLab is the intelligent orchestration platform"));
    assert.ok(!/[<>]|&lt;|&quot;/.test(remote.description ?? ""));

    assert.equal(bangalore.isRemote, null);
    assert.deepEqual(bangalore.locations, ["Bangalore, India", "India"]);

    assert.equal(paid.compensation, "USD 115200 – 162000");
  });

  test("the broken fixture fails with the response shape", async () => {
    await assert.rejects(
      fetchOffers({ slug: "broken-shape" }, fixtureFetchText),
      UnexpectedShapeError,
    );
  });
});

describe("request", () => {
  test("sends exactly one request to the board URL with content and pay transparency", async () => {
    const urls: string[] = [];
    const fetchText: FetchText = (url) => {
      urls.push(url);
      return Promise.resolve(JSON.stringify({ jobs: [job(), job({ id: 102 })] }));
    };

    const offers = await fetchOffers({ slug: "a b" }, fetchText);

    assert.equal(offers.length, 2);
    assert.deepEqual(urls, [
      "https://boards-api.greenhouse.io/v1/boards/a%20b/jobs?content=true&pay_transparency=true",
    ]);
  });
});

describe("mapping", () => {
  test("id becomes a string and the first department is kept", async () => {
    const offer = await readOne({
      id: 8773028002,
      departments: [{ name: "Eng" }, { name: "Ops" }],
    });

    assert.equal(offer.atsId, "8773028002");
    assert.equal(offer.department, "Eng");
    assert.equal(offer.team, null);
    assert.equal(offer.employmentType, null);
    assert.equal(offer.workplaceType, null);
  });

  test("locations are the location then offices, deduplicated case-insensitively", async () => {
    const offer = await readOne({
      location: { name: " Remote, EMEA " },
      offices: [{ name: "remote, emea" }, { name: "Berlin" }, { name: "Berlin" }, {}],
    });

    assert.deepEqual(offer.locations, ["Remote, EMEA", "Berlin"]);
  });

  test("a remote word in the location sets isRemote true", async () => {
    assert.equal((await readOne({ location: { name: "Remote, EMEA" } })).isRemote, true);
  });

  test("a remote word in an office sets isRemote true", async () => {
    const offer = await readOne({ offices: [{ name: "Remote - Poland" }] });

    assert.equal(offer.isRemote, true);
  });

  test("no remote word gives null, not false", async () => {
    assert.equal((await readOne({ location: { name: "Warsaw, Poland" } })).isRemote, null);
  });

  for (const name of [
    "Non-remote",
    "Not remote",
    "No remote",
    "Onsite, no remote",
    "Hybrid (remote 2 days)",
    "Hybrid - Remote Poland",
  ]) {
    test(`"${name}" is not a remote statement`, async () => {
      assert.equal((await readOne({ location: { name } })).isRemote, null);
    });
  }

  for (const name of ["Remote, EMEA", "Remote Ireland", "Remote - Poland"]) {
    test(`"${name}" is remote`, async () => {
      assert.equal((await readOne({ location: { name } })).isRemote, true);
    });
  }

  test("remote must be a whole word", async () => {
    assert.equal((await readOne({ location: { name: "Remoteville" } })).isRemote, null);
  });

  test("publishedAt is first_published and never updated_at", async () => {
    assert.equal(
      (await readOne({ first_published: "2026-01-02T03:04:05Z" })).publishedAt,
      "2026-01-02T03:04:05Z",
    );
    assert.equal((await readOne({ updated_at: "2026-01-02T03:04:05Z" })).publishedAt, null);
  });

  test("missing optional fields become null or empty", async () => {
    const offer = await readOne({ location: undefined, offices: "x", departments: null });

    assert.deepEqual(offer.locations, []);
    assert.equal(offer.department, null);
    assert.equal(offer.description, null);
    assert.equal(offer.compensation, null);
  });

  test("an entity-escaped description becomes plain text, decoded once for markup and once for text", async () => {
    const offer = await readOne({
      content:
        "&lt;p&gt;Use &amp;lt;b&amp;gt;&lt;/p&gt;&lt;ul&gt;&lt;li&gt;One&lt;/li&gt;&lt;/ul&gt;",
    });

    assert.equal(offer.description, "Use <b>\n- One");
  });
});

describe("compensation", () => {
  test("cents become whole units that parseCompensation reads", async () => {
    const offer = await readOne({
      pay_input_ranges: [{ min_cents: 15000000, max_cents: 20000000, currency_type: "USD" }],
    });

    assert.equal(offer.compensation, "USD 150000 – 200000");
    assert.deepEqual(parseCompensation(offer.compensation), {
      currency: "USD",
      upper: 200000,
      period: "year",
    });
  });

  test("ranges are joined by a bullet in API order", async () => {
    const offer = await readOne({
      pay_input_ranges: [
        { min_cents: 10000000, max_cents: 12000000, currency_type: "USD" },
        { min_cents: 9000000, max_cents: 11000000, currency_type: "EUR" },
      ],
    });

    assert.equal(offer.compensation, "USD 100000 – 120000 • EUR 90000 – 110000");
  });

  test("a missing bound uses the other one alone", async () => {
    const offer = await readOne({
      pay_input_ranges: [{ max_cents: 12050000, currency_type: "EUR" }],
    });

    assert.equal(offer.compensation, "EUR 120500");
  });

  test("no ranges, an empty list or unusable entries give null", async () => {
    assert.equal((await readOne()).compensation, null);
    assert.equal((await readOne({ pay_input_ranges: [] })).compensation, null);
    assert.equal((await readOne({ pay_input_ranges: "x" })).compensation, null);
    assert.equal(
      (
        await readOne({
          pay_input_ranges: [{ currency_type: "USD" }, { min_cents: 1, max_cents: 2 }],
        })
      ).compensation,
      null,
    );
  });
});

describe("shape checks", () => {
  const shapeError = (path: string) => (error: unknown) =>
    error instanceof UnexpectedShapeError && error.message.includes(path);

  test("a body that is not an object with jobs", async () => {
    await assert.rejects(fetchOffers({ slug: "acme" }, bodyFetchText({})), shapeError("jobs"));
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: {} })),
      shapeError("jobs"),
    );
    await assert.rejects(fetchOffers({ slug: "acme" }, bodyFetchText([])), shapeError("jobs"));
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText("<html>")),
      UnexpectedShapeError,
    );
  });

  test("a job without a numeric id", async () => {
    for (const id of [undefined, "101", Number.NaN]) {
      await assert.rejects(
        fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job(), job({ id })] })),
        shapeError("jobs[1].id"),
      );
    }
  });

  test("a job without a title", async () => {
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job({ title: undefined })] })),
      shapeError("jobs[0].title"),
    );
  });

  test("a job that is not an object", async () => {
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [null] })),
      shapeError("jobs[0]"),
    );
  });

  test("an http URL", async () => {
    await assert.rejects(
      fetchOffers(
        { slug: "acme" },
        bodyFetchText({
          jobs: [job({ absolute_url: "http://job-boards.greenhouse.io/acme/jobs/1" })],
        }),
      ),
      shapeError("jobs[0].absolute_url"),
    );
  });
});
