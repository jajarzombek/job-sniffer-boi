import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fetchOffers } from "../src/ats/ashby.ts";
import { UnexpectedShapeError } from "../src/ats/shape.ts";
import { createFixtureFetchText, FetchError, type FetchText } from "../src/fetch.ts";
import { loadWatchlist } from "../src/watchlist.ts";

const fixturesDir = path.join(import.meta.dirname, "fixtures");
const fixtureFetchText = createFixtureFetchText(fixturesDir);

function bodyFetchText(body: unknown): FetchText {
  return () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body));
}

function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "job-1",
    title: "Backend Engineer",
    isListed: true,
    jobUrl: "https://jobs.ashbyhq.com/acme/job-1",
    ...overrides,
  };
}

describe("recorded Ashby fixtures", () => {
  const ashbyDir = path.join(fixturesDir, "ashby");
  const files = fs.readdirSync(ashbyDir).filter((file) => file.endsWith(".json"));

  test("every fixture is valid JSON", () => {
    assert.deepEqual(files.sort(), [
      "broken-shape.json",
      "clickhouse.json",
      "n8n.json",
      "resend.json",
      "supabase.json",
    ]);
    for (const file of files) {
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(ashbyDir, file), "utf8")));
    }
  });

  test("the fixture watchlist loads and names one slug without a recorded file", () => {
    const entries = loadWatchlist(path.join(fixturesDir, "watchlist.json")).filter(
      (entry) => entry.ats === "ashby",
    );

    assert.deepEqual(
      entries.map((entry) => entry.slug),
      ["n8n", "resend", "clickhouse", "broken-shape", "missing"],
    );
    assert.equal(fs.existsSync(path.join(ashbyDir, "missing.json")), false);
  });

  test("fixtures contain no email addresses", () => {
    for (const file of files) {
      const text = fs.readFileSync(path.join(ashbyDir, file), "utf8");
      assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, file);
    }
  });
});

describe("fetchOffers (Ashby)", () => {
  test("requests the public job board URL with compensation, encoding the slug", async () => {
    const urls: string[] = [];
    const fetchText: FetchText = (url) => {
      urls.push(url);
      return Promise.resolve(JSON.stringify({ apiVersion: "1", jobs: [] }));
    };

    await fetchOffers({ slug: "n8n" }, fetchText);
    await fetchOffers({ slug: "a b/c?d" }, fetchText);

    assert.deepEqual(urls, [
      "https://api.ashbyhq.com/posting-api/job-board/n8n?includeCompensation=true",
      "https://api.ashbyhq.com/posting-api/job-board/a%20b%2Fc%3Fd?includeCompensation=true",
    ]);
  });

  test("maps listed jobs to offers with locations primary first, compensation and description", async () => {
    const offers = await fetchOffers({ slug: "n8n" }, fixtureFetchText);

    assert.equal(offers.length, 2);
    assert.deepEqual(offers[0], {
      ats: "ashby",
      atsId: "24ad7d68-fac9-476c-b9fa-3410d73a6d7d",
      title: "Staff Platform Engineer, Agentic Engineering",
      department: "Engineering",
      team: "DevXP",
      employmentType: "FullTime",
      workplaceType: "Remote",
      isRemote: true,
      locations: ["Germany", "Bosnia", "Romania"],
      url: "https://jobs.ashbyhq.com/n8n/24ad7d68-fac9-476c-b9fa-3410d73a6d7d",
      publishedAt: "2026-11-10T09:57:41.341+00:00",
      compensation: "€127.5K – €201.6K • Offers Equity • Multiple Ranges",
      description: "The AI orchestration of your wildest imagination.",
    });
  });

  test("drops unlisted jobs", async () => {
    const offers = await fetchOffers({ slug: "resend" }, fixtureFetchText);

    assert.deepEqual(
      offers.map((offer) => offer.atsId),
      ["8c290ac4-22b4-4072-86e0-b6f5a97213d6", "6589bee8-3ec9-4620-90b6-890b23464c4d"],
    );
    assert.equal(offers[0]?.compensation, null);
  });

  test("reads the ClickHouse recording: Hybrid and non-EUR compensation", async () => {
    const offers = await fetchOffers({ slug: "clickhouse" }, fixtureFetchText);

    assert.deepEqual(
      offers.map((offer) => [offer.workplaceType, offer.compensation]),
      [
        ["Hybrid", "€90K – €160K • Offers Equity"],
        ["Remote", "$170K – $250K • Offers Equity • Multiple Ranges"],
        ["Remote", "CA$150K – CA$230K • Offers Equity"],
        ["Remote", "€100K – €140K • Offers Equity"],
        ["Remote", "€100K – €140K • Offers Equity"],
      ],
    );
  });

  test("reads the Supabase recording: remote jobs, some without a workplace type", async () => {
    const offers = await fetchOffers({ slug: "supabase" }, fixtureFetchText);

    assert.deepEqual(
      offers.map((offer) => [
        offer.title,
        offer.locations,
        offer.workplaceType,
        offer.compensation,
      ]),
      [
        ["Head of Ecosystem", ["Remote, AMER"], "Remote", null],
        ["Support Engineer (EMEA)", ["Remote, EMEA"], null, null],
        ["Software Engineer - Auth", ["Remote, Global"], "Remote", null],
      ],
    );
  });

  test("an empty jobs array gives no offers", async () => {
    const offers = await fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [] }));

    assert.deepEqual(offers, []);
  });

  test("missing optional fields and an empty workplace type become null", async () => {
    const offers = await fetchOffers(
      { slug: "acme" },
      bodyFetchText({ jobs: [job({ workplaceType: "", location: "", secondaryLocations: "x" })] }),
    );

    assert.deepEqual(offers, [
      {
        ats: "ashby",
        atsId: "job-1",
        title: "Backend Engineer",
        department: null,
        team: null,
        employmentType: null,
        workplaceType: null,
        isRemote: null,
        locations: [],
        url: "https://jobs.ashbyhq.com/acme/job-1",
        publishedAt: null,
        compensation: null,
        description: null,
      },
    ]);
  });

  test("a body without jobs throws UnexpectedShapeError naming the path", async () => {
    await assert.rejects(fetchOffers({ slug: "broken-shape" }, fixtureFetchText), (error) => {
      assert.ok(error instanceof UnexpectedShapeError);
      assert.match(error.message, /Unexpected response shape: jobs must be an array/);
      return true;
    });
  });

  test("a job with a bad required field throws naming the job path", async () => {
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job(), job({ isListed: "yes" })] })),
      (error) => {
        assert.ok(error instanceof UnexpectedShapeError);
        assert.match(error.message, /jobs\[1\]\.isListed must be a boolean/);
        return true;
      },
    );
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job({ id: 7 })] })),
      /jobs\[0\]\.id must be a string/,
    );
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [null] })),
      /jobs\[0\] must be an object/,
    );
  });

  for (const jobUrl of ["javascript:alert(1)", "http://jobs.ashbyhq.com/acme/1", "not a url"]) {
    test(`a jobUrl that is not an https URL throws naming the job path: ${jobUrl}`, async () => {
      await assert.rejects(
        fetchOffers({ slug: "acme" }, bodyFetchText({ jobs: [job(), job({ jobUrl })] })),
        (error) => {
          assert.ok(error instanceof UnexpectedShapeError);
          assert.match(error.message, /jobs\[1\]\.jobUrl must be an https URL/);
          return true;
        },
      );
    });
  }

  test("a body that is not JSON throws UnexpectedShapeError", async () => {
    await assert.rejects(
      fetchOffers({ slug: "acme" }, bodyFetchText("<html>maintenance</html>")),
      (error) => {
        assert.ok(error instanceof UnexpectedShapeError);
        assert.match(error.message, /Unexpected response shape: body is not JSON/);
        return true;
      },
    );
  });

  test("a fetch failure propagates as FetchError", async () => {
    await assert.rejects(fetchOffers({ slug: "missing" }, fixtureFetchText), (error) => {
      assert.ok(error instanceof FetchError);
      assert.equal(error.status, 404);
      return true;
    });
  });
});
