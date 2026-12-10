import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createFetchText, createFixtureFetchText, FetchError } from "../src/fetch.ts";
import { ECB_RATES_URL } from "../src/fx.ts";

const BOARD_URL = "https://api.ashbyhq.com/posting-api/job-board/n8n?includeCompensation=true";

interface FakeCall {
  url: string;
  headers: Headers;
  signal: AbortSignal | null | undefined;
  startedAt: number;
}

/** A fake clock plus a fake fetch that records calls and takes `durationMs` of fake time. */
function fakeWorld(respond: () => Response | Promise<Response> = () => new Response("ok")) {
  let clock = 0;
  const calls: FakeCall[] = [];
  const sleeps: number[] = [];
  const durationMs = 200;
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({
      url: input instanceof Request ? input.url : input.toString(),
      headers: new Headers(init?.headers),
      signal: init?.signal,
      startedAt: clock,
    });
    clock += durationMs;
    return respond();
  };
  return {
    calls,
    sleeps,
    durationMs,
    advance: (ms: number) => {
      clock += ms;
    },
    deps: {
      fetch: fakeFetch,
      now: () => clock,
      sleep: (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    },
  };
}

describe("createFetchText", () => {
  test("returns the body of a 2xx response", async () => {
    const world = fakeWorld(() => new Response('{"jobs":[]}'));
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    assert.equal(await fetchText(BOARD_URL), '{"jobs":[]}');
    assert.equal(world.calls[0]?.url, BOARD_URL);
  });

  test("the first request does not wait", async () => {
    const world = fakeWorld();
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await fetchText(BOARD_URL);

    assert.deepEqual(world.sleeps, []);
  });

  test("the second request waits for the rest of the delay after the first one ended", async () => {
    const world = fakeWorld();
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await fetchText(BOARD_URL);
    const firstEndedAt = world.durationMs;
    world.advance(300);
    await fetchText(BOARD_URL);

    const secondStartedAt = world.calls[1]?.startedAt ?? 0;
    assert.ok(
      secondStartedAt - firstEndedAt >= 1000,
      `second request started ${String(secondStartedAt - firstEndedAt)} ms after the first ended`,
    );
    assert.deepEqual(world.sleeps, [700]);
  });

  test("concurrent calls are sent one at a time with the delay between them", async () => {
    const world = fakeWorld();
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await Promise.all([fetchText(BOARD_URL), fetchText(BOARD_URL), fetchText(BOARD_URL)]);

    const starts = world.calls.map((call) => call.startedAt);
    assert.deepEqual(starts, [0, 1200, 2400]);
  });

  test("a failed request still counts for the delay", async () => {
    let status = 500;
    const world = fakeWorld(() => new Response("error", { status }));
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await assert.rejects(fetchText(BOARD_URL), FetchError);
    status = 200;
    await fetchText(BOARD_URL);

    assert.deepEqual(world.sleeps, [1000]);
  });

  test("a body over 50 MB throws FetchError with no status and cancels the stream", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const world = fakeWorld(() => new Response(body));
    const fetchText = createFetchText({ delayMs: 0, timeoutMs: 30_000, ...world.deps });

    await assert.rejects(fetchText(BOARD_URL), (error: unknown) => {
      assert.ok(error instanceof FetchError);
      assert.equal(error.status, undefined);
      return true;
    });
    assert.equal(cancelled, true);
    assert.ok(sent <= 53, `read ${String(sent)} chunks`);
  });

  test("a multi-byte character split across chunks is decoded whole", async () => {
    const bytes = new TextEncoder().encode("zażółć");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 3));
        controller.enqueue(bytes.slice(3));
        controller.close();
      },
    });
    const world = fakeWorld(() => new Response(body));
    const fetchText = createFetchText({ delayMs: 0, timeoutMs: 30_000, ...world.deps });

    assert.equal(await fetchText(BOARD_URL), "zażółć");
  });

  test("sends a generic User-Agent", async () => {
    const world = fakeWorld();
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await fetchText(BOARD_URL);

    assert.equal(
      world.calls[0]?.headers.get("user-agent"),
      "job-sniffer-boi (personal job search tool)",
    );
  });

  test("passes an abort signal to every request", async () => {
    const world = fakeWorld();
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await fetchText(BOARD_URL);

    assert.ok(world.calls[0]?.signal instanceof AbortSignal);
  });

  test("a non-2xx response throws FetchError with the status", async () => {
    const world = fakeWorld(() => new Response("Not Found", { status: 404 }));
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await assert.rejects(fetchText(BOARD_URL), (error: unknown) => {
      assert.ok(error instanceof FetchError);
      assert.equal(error.status, 404);
      assert.equal(error.message, "HTTP 404");
      return true;
    });
  });

  test("a network error throws FetchError with the cause and no status", async () => {
    const cause = new TypeError("fetch failed");
    const world = fakeWorld(() => Promise.reject(cause));
    const fetchText = createFetchText({ delayMs: 1000, timeoutMs: 30_000, ...world.deps });

    await assert.rejects(fetchText(BOARD_URL), (error: unknown) => {
      assert.ok(error instanceof FetchError);
      assert.equal(error.status, undefined);
      assert.equal(error.cause, cause);
      assert.match(error.message, /fetch failed/);
      return true;
    });
  });

  test("a request that exceeds the time limit throws FetchError naming the timeout", async () => {
    // The fake fetch never answers; it rejects only when the request's signal aborts.
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        assert.ok(signal);
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    const fetchText = createFetchText({
      delayMs: 0,
      timeoutMs: 5,
      fetch: hangingFetch,
      now: () => 0,
      sleep: () => Promise.resolve(),
    });

    await assert.rejects(fetchText(BOARD_URL), (error: unknown) => {
      assert.ok(error instanceof FetchError);
      assert.equal(error.status, undefined);
      assert.match(error.message, /timed out after 5 ms/);
      return true;
    });
  });
});

describe("createFixtureFetchText", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
    fs.mkdirSync(path.join(dir, "ashby"));
    fs.writeFileSync(path.join(dir, "ashby", "n8n.json"), '{"apiVersion":"1","jobs":[]}');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("maps an Ashby board URL to the recorded file", async () => {
    const fetchText = createFixtureFetchText(dir);

    assert.equal(await fetchText(BOARD_URL), '{"apiVersion":"1","jobs":[]}');
  });

  test("maps a board URL without a query string", async () => {
    const fetchText = createFixtureFetchText(dir);

    assert.equal(
      await fetchText("https://api.ashbyhq.com/posting-api/job-board/n8n"),
      '{"apiVersion":"1","jobs":[]}',
    );
  });

  test("throws FetchError 404 when no file is recorded for the slug", async () => {
    const fetchText = createFixtureFetchText(dir);

    await assert.rejects(
      fetchText("https://api.ashbyhq.com/posting-api/job-board/missing?includeCompensation=true"),
      (error: unknown) => {
        assert.ok(error instanceof FetchError);
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  test("maps ECB_RATES_URL to the recorded rates file", async () => {
    fs.mkdirSync(path.join(dir, "ecb"));
    fs.writeFileSync(path.join(dir, "ecb", "eurofxref-daily.xml"), "<Cube/>");
    const fetchText = createFixtureFetchText(dir);

    assert.equal(await fetchText(ECB_RATES_URL), "<Cube/>");
  });

  test("maps each source URL exactly to its recorded page", async () => {
    const pages = {
      "https://workremotely.eu/api/jobs": "workremotely/jobs.json",
      "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md":
        "europeanremote/readme.md",
      "https://justjoin.it/job-offers/remote": "justjoinit/remote.html",
    };
    for (const file of Object.values(pages)) {
      fs.mkdirSync(path.dirname(path.join(dir, "sources", file)), { recursive: true });
      fs.writeFileSync(path.join(dir, "sources", file), `page ${file}`);
    }
    const fetchText = createFixtureFetchText(dir);

    for (const [url, file] of Object.entries(pages)) {
      assert.equal(await fetchText(url), `page ${file}`);
    }
    await assert.rejects(
      fetchText("https://workremotely.eu/api/jobs?scope=older"),
      /No fixture mapping/,
    );
  });

  test("rejects a URL it has no mapping for", async () => {
    const fetchText = createFixtureFetchText(dir);

    await assert.rejects(fetchText("https://example.com/n8n"), /No fixture mapping/);
  });

  test("never reads outside the fixture directory", async () => {
    fs.writeFileSync(path.join(dir, "secret.json"), "secret");
    const fetchText = createFixtureFetchText(dir);

    await assert.rejects(
      fetchText("https://api.ashbyhq.com/posting-api/job-board/..%2Fsecret"),
      /No fixture mapping/,
    );
  });
});

describe("createFixtureFetchText host table", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
    for (const ats of ["greenhouse", "lever", "workable"]) {
      fs.mkdirSync(path.join(dir, ats));
      fs.writeFileSync(path.join(dir, ats, "acme.json"), `from ${ats}`);
    }
    fs.writeFileSync(path.join(dir, "secret.json"), "secret");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const boards = [
    [
      "greenhouse",
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true&pay_transparency=true",
    ],
    ["lever", "https://api.lever.co/v0/postings/acme?mode=json"],
    ["workable", "https://apply.workable.com/api/v1/widget/accounts/acme?details=true"],
  ] as const;

  for (const [ats, url] of boards) {
    test(`maps a ${ats} board URL with a query string to ${ats}/<slug>.json`, async () => {
      assert.equal(await createFixtureFetchText(dir)(url), `from ${ats}`);
    });
  }

  test("a mapped URL with no file throws FetchError 404", async () => {
    await assert.rejects(
      createFixtureFetchText(dir)("https://api.lever.co/v0/postings/missing"),
      (error: unknown) => error instanceof FetchError && error.status === 404,
    );
  });

  test("a board path on another ATS host has no mapping", async () => {
    await assert.rejects(
      createFixtureFetchText(dir)("https://api.lever.co/v1/boards/acme/jobs"),
      /No fixture mapping/,
    );
  });

  const bad = [
    "https://api.lever.co/v0/postings/..",
    "https://api.lever.co/v0/postings/.hidden",
    "https://api.lever.co/v0/postings/a%2F..%2Fb",
    "https://api.lever.co/v0/postings/acme/extra",
    "https://boards-api.greenhouse.io/v1/boards/../jobs",
    "https://apply.workable.com/api/v1/widget/accounts/.hidden",
  ];
  for (const url of bad) {
    test(`rejects ${url}`, async () => {
      await assert.rejects(createFixtureFetchText(dir)(url), /No fixture mapping/);
    });
  }
});
