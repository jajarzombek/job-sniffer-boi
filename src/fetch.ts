import fs from "node:fs/promises";
import path from "node:path";
import { ECB_RATES_URL } from "./fx.ts";
import { europeanRemote } from "./sources/europeanremote.ts";
import { justJoinIt } from "./sources/justjoinit.ts";
import { workRemotely } from "./sources/workremotely.ts";

export type FetchText = (url: string) => Promise<string>;

const USER_AGENT = "job-sniffer-boi (personal job search tool)";

/** The largest response body `fetchText` reads; a board is far smaller, so more is a fault or an attack. */
const MAX_BODY_BYTES = 50 * 1024 * 1024;

/** Thrown for a non-2xx answer (`status`), or a network error or timeout (`cause`). */
export class FetchError extends Error {
  readonly status: number | undefined;

  constructor(message: string, options: { status?: number; cause?: unknown }) {
    super(message, { cause: options.cause });
    this.name = "FetchError";
    this.status = options.status;
  }
}

interface FetchTextOptions {
  delayMs: number;
  timeoutMs: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Reads the body as UTF-8 text; past `MAX_BODY_BYTES` it cancels the stream and throws. */
async function readBody(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new FetchError(`Response body larger than ${String(MAX_BODY_BYTES)} bytes`, {});
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The live `fetchText`: requests run one at a time, at least `delayMs` apart
 * (from the end of one to the start of the next), each limited to `timeoutMs`.
 */
export function createFetchText({
  delayMs,
  timeoutMs,
  fetch: fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
}: FetchTextOptions): FetchText {
  let lastEndedAt: number | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  async function request(url: string): Promise<string> {
    if (lastEndedAt !== undefined) {
      const wait = lastEndedAt + delayMs - now();
      if (wait > 0) await sleep(wait);
    }
    try {
      const response = await fetchImpl(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new FetchError(`HTTP ${String(response.status)}`, { status: response.status });
      }
      return await readBody(response);
    } catch (error) {
      if (error instanceof FetchError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new FetchError(`Request timed out after ${String(timeoutMs)} ms`, { cause: error });
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new FetchError(`Network error: ${reason}`, { cause: error });
    } finally {
      lastEndedAt = now();
    }
  }

  return (url) => {
    const result = queue.then(() => request(url));
    queue = result.catch(() => undefined);
    return result;
  };
}

const SLUG = "([A-Za-z0-9_-][A-Za-z0-9._-]*)";

/** Where each ATS answers a board request, and the fixture subdirectory that stands in for it. */
const FIXTURE_HOSTS: Record<string, { path: RegExp; dir: string }> = {
  "api.ashbyhq.com": { path: new RegExp(`^/posting-api/job-board/${SLUG}$`), dir: "ashby" },
  "boards-api.greenhouse.io": { path: new RegExp(`^/v1/boards/${SLUG}/jobs$`), dir: "greenhouse" },
  "api.lever.co": { path: new RegExp(`^/v0/postings/${SLUG}$`), dir: "lever" },
  "apply.workable.com": {
    path: new RegExp(`^/api/v1/widget/accounts/${SLUG}$`),
    dir: "workable",
  },
};

/** Each source's exact URL and its recorded page under `<dir>/sources/`. */
const FIXTURE_SOURCES = new Map([
  [workRemotely.url, "workremotely/jobs.json"],
  [europeanRemote.url, "europeanremote/readme.md"],
  [justJoinIt.url, "justjoinit/remote.html"],
]);

/**
 * A `fetchText` with no network: a board URL of a known ATS host is answered from
 * `<dir>/<ats>/<slug>.json` (the query string is ignored), `ECB_RATES_URL` from
 * `<dir>/ecb/eurofxref-daily.xml` and each source's exact URL from `<dir>/sources/`.
 */
export function createFixtureFetchText(dir: string): FetchText {
  return async (url) => {
    if (url === ECB_RATES_URL) return readRecording(path.join(dir, "ecb", "eurofxref-daily.xml"));
    const page = FIXTURE_SOURCES.get(url);
    if (page !== undefined) return readRecording(path.join(dir, "sources", page));
    const parsed = new URL(url);
    const host = Object.hasOwn(FIXTURE_HOSTS, parsed.hostname)
      ? FIXTURE_HOSTS[parsed.hostname]
      : undefined;
    const slug = host?.path.exec(parsed.pathname)?.[1];
    if (host === undefined || slug === undefined) throw new Error(`No fixture mapping for ${url}`);
    return readRecording(path.join(dir, host.dir, `${slug}.json`));
  };
}

async function readRecording(file: string): Promise<string> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new FetchError("HTTP 404", { status: 404, cause: error });
    }
    throw error;
  }
}
