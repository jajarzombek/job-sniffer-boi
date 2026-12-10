import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import {
  companyOffers,
  companyResearch,
  getCompany,
  getOffer,
  lastScan,
  listCompanies,
  listOffers,
  requestResearch,
  setOfferTracking,
} from "../db.ts";
import { boardUrl } from "../dossier.ts";
import type { ScoreConfig } from "../score.ts";
import type { Section } from "../sections.ts";
import { companyPage, listPage, offerPage } from "./html.ts";
import { buildList, parseListQuery, parseTrackingForm } from "./view.ts";

export interface Dashboard {
  /** `http://127.0.0.1:<port>/` with the port actually bound. */
  url: string;
  port: number;
  address: string;
  /** Stops accepting connections, drops open ones and resolves when the server is closed. */
  close(): Promise<void>;
}

const HOST = "127.0.0.1";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  // `same-origin`, not `no-referrer`: under `no-referrer` a form post sends `Origin: null`.
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const HTML = "text/html; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

function send(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, { ...SECURITY_HEADERS, ...extra, "Content-Type": contentType });
  res.end(body);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  extra: Record<string, string> = {},
): void {
  send(res, status, JSON_TYPE, JSON.stringify({ error: { code, message } }), extra);
}

/** Largest accepted form body in bytes; a 4000-character note of 3-byte characters fits. */
const MAX_BODY_BYTES = 65_536;

/** Thrown by `readFormBody` when the body passes `MAX_BODY_BYTES`. */
class BodyTooLarge extends Error {}

/**
 * Reads the body as UTF-8 form fields. Refuses at once when `Content-Length` says more than
 * `limit`, otherwise counts while streaming and stops buffering at the first byte over it.
 */
function readFormBody(req: http.IncomingMessage, limit: number): Promise<URLSearchParams> {
  const declared = req.headers["content-length"];
  if (declared !== undefined && Number(declared) > limit) {
    return Promise.reject(new BodyTooLarge());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (error: Error) => {
      req.off("data", onData);
      req.off("end", onEnd);
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) stop(new BodyTooLarge());
      else chunks.push(chunk);
    };
    const onEnd = () => {
      resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", stop);
  });
}

/** True when `sent` equals `expected`, compared in constant time. */
function tokenMatches(sent: string | null, expected: string): boolean {
  if (sent === null) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const ID = "([1-9][0-9]{0,14})";

interface Route {
  pattern: RegExp;
  method: "GET" | "POST";
  /** `id` is the number captured from the path, or 0 for routes without one. */
  handle: (id: number, url: URL, req: http.IncomingMessage, res: http.ServerResponse) => unknown;
}

/** Starts the dashboard on 127.0.0.1. Port 0 lets the system choose. */
export function startDashboard(options: {
  db: DatabaseSync;
  port: number;
  /** Criteria and weights for the weighted score, applied at display time. */
  scoreConfig: ScoreConfig;
  /** The dossier sections in prompt order (`sectionsFor`), for the company page. */
  sections: readonly Section[];
  stderr: (text: string) => void;
  /** The time of a write, ISO 8601 UTC. */
  now: () => string;
}): Promise<Dashboard> {
  const { db, sections, stderr, now } = options;
  const { criteria } = options.scoreConfig;
  let allowedHosts: string[] = [];
  let allowedOrigins: string[] = [];
  /** Per-process form token, put in a hidden field of every write form. */
  const token = randomBytes(32).toString("base64url");
  /** Read once per start; a missing file is a broken checkout and fails here, naming the file. */
  const stylesheet = readFileSync(new URL("./style.css", import.meta.url), "utf8");

  function redirect(res: http.ServerResponse, location: string): void {
    send(res, 303, "text/plain; charset=utf-8", "", { Location: location });
  }

  /**
   * The checks in front of every write: Origin, content type, body size, token. Answers and
   * returns undefined when one fails, else the form fields.
   */
  async function writeForm(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<URLSearchParams | undefined> {
    const origin = req.headers.origin;
    if (origin === undefined || !allowedOrigins.includes(origin)) {
      sendError(
        res,
        403,
        "forbidden_origin",
        "Writes are accepted only from this dashboard's pages.",
        // Refused before the body is read: close rather than leave it unread on the connection.
        { Connection: "close" },
      );
      return undefined;
    }
    const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") {
      sendError(
        res,
        415,
        "unsupported_media_type",
        "Send the form as application/x-www-form-urlencoded.",
        { Connection: "close" },
      );
      return undefined;
    }
    let params: URLSearchParams;
    try {
      params = await readFormBody(req, MAX_BODY_BYTES);
    } catch (error) {
      // The client hung up mid-body: nobody is left to answer, and it is not a dashboard error.
      if (req.destroyed) return undefined;
      if (!(error instanceof BodyTooLarge)) throw error;
      // Node discards the rest of the body; the connection closes after this answer.
      sendError(res, 413, "body_too_large", "The form is larger than 65536 bytes.", {
        Connection: "close",
      });
      return undefined;
    }
    if (!tokenMatches(params.get("token"), token)) {
      sendError(
        res,
        403,
        "invalid_token",
        "The form is out of date, for example after a dashboard restart. Reload the page and try again.",
      );
      return undefined;
    }
    return params;
  }

  const routes: Route[] = [
    {
      pattern: /^\/$/,
      method: "GET",
      handle: (_id, url, _req, res) => {
        const parsed = parseListQuery(url.searchParams);
        if (!parsed.ok) {
          sendError(res, 400, parsed.code, parsed.message);
          return;
        }
        const view = buildList(listOffers(db), lastScan(db), parsed.filters, criteria);
        send(
          res,
          200,
          HTML,
          listPage(view, { companies: listCompanies(db), filters: parsed.filters }),
        );
      },
    },
    {
      pattern: /^\/style\.css$/,
      method: "GET",
      handle: (_id, _url, _req, res) => {
        send(res, 200, CSS, stylesheet);
      },
    },
    {
      pattern: new RegExp(`^/offers/${ID}$`),
      method: "GET",
      handle: (id, _url, _req, res) => {
        const offer = getOffer(db, id);
        if (offer === undefined) sendError(res, 404, "offer_not_found", "No offer has that id.");
        else
          send(
            res,
            200,
            HTML,
            offerPage(offer, criteria, companyResearch(db, offer.companyId), token),
          );
      },
    },
    {
      pattern: new RegExp(`^/offers/${ID}/tracking$`),
      method: "POST",
      handle: async (id, _url, req, res) => {
        const params = await writeForm(req, res);
        if (params === undefined) return;
        const form = parseTrackingForm(params);
        if (!form.ok) {
          sendError(res, 400, form.code, form.message);
          return;
        }
        if (getOffer(db, id) === undefined) {
          sendError(res, 404, "offer_not_found", "No offer has that id.");
          return;
        }
        setOfferTracking(db, id, { status: form.status, note: form.note }, now());
        redirect(res, `/offers/${String(id)}`);
      },
    },
    {
      pattern: new RegExp(`^/companies/${ID}$`),
      method: "GET",
      handle: (id, _url, _req, res) => {
        const company = getCompany(db, id);
        if (company === undefined) {
          sendError(res, 404, "company_not_found", "No company has that id.");
        } else {
          send(
            res,
            200,
            HTML,
            companyPage(company, companyOffers(db, id), companyResearch(db, id), token, sections),
          );
        }
      },
    },
    {
      pattern: new RegExp(`^/companies/${ID}/research$`),
      method: "POST",
      handle: async (id, _url, req, res) => {
        if ((await writeForm(req, res)) === undefined) return;
        const company = getCompany(db, id);
        if (company === undefined) {
          sendError(res, 404, "company_not_found", "No company has that id.");
          return;
        }
        if (boardUrl(company.ats, company.slug) === null) {
          sendError(
            res,
            400,
            "research_unsupported",
            "Research needs a public job board, and this company's ATS has none job-sniffer-boi knows.",
          );
          return;
        }
        requestResearch(db, id, now());
        redirect(res, `/companies/${String(id)}`);
      },
    },
  ];

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Check order: Host, route, method, then the route's own checks.
    const host = req.headers.host?.toLowerCase();
    if (host === undefined || !allowedHosts.includes(host)) {
      sendError(
        res,
        403,
        "forbidden_host",
        "This dashboard answers only on 127.0.0.1 and localhost.",
      );
      return;
    }
    const rawUrl = req.url ?? "/";
    const url = rawUrl.startsWith("/") ? new URL(`http://${HOST}${rawUrl}`) : undefined;
    let route: Route | undefined;
    let match: RegExpExecArray | null = null;
    for (const candidate of routes) {
      match = url === undefined ? null : candidate.pattern.exec(url.pathname);
      if (match !== null) {
        route = candidate;
        break;
      }
    }
    if (url === undefined || route === undefined) {
      sendError(res, 404, "not_found", "Not found.");
      return;
    }
    if (req.method !== route.method) {
      sendError(res, 405, "method_not_allowed", `Only ${route.method} is allowed here.`, {
        Allow: route.method,
      });
      return;
    }
    await route.handle(Number(match?.[1] ?? 0), url, req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      stderr(
        `Dashboard error on ${req.method ?? "?"} ${req.url ?? "?"}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      if (res.headersSent) res.destroy();
      else sendError(res, 500, "internal_error", "Internal error.");
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, HOST, () => {
      server.off("error", reject);
      const { port, address } = server.address() as AddressInfo;
      allowedHosts = [`127.0.0.1:${String(port)}`, `localhost:${String(port)}`];
      allowedOrigins = allowedHosts.map((allowed) => `http://${allowed}`);
      resolve({
        url: `http://${HOST}:${String(port)}/`,
        port,
        address,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              done();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
}
