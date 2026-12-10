import {
  isStatus,
  STATUSES,
  type FilterReason,
  type OfferListRow,
  type OfferStatus,
} from "../db.ts";
import { weightedScore, type CriterionDef } from "../score.ts";

const STATUS_MESSAGE = `status must be one of ${STATUSES.join(", ")}.`;

export interface ListFilters {
  companyId?: number;
  q?: string;
  gone: boolean;
  /** Include offers whose score lists a disqualifier. */
  disqualified?: boolean;
  /** Only offers with this status; when unset, offers the user rejected are left out. */
  status?: OfferStatus;
  /** Include offers the hard filter rejected. */
  filtered?: boolean;
}

export type ParsedListQuery =
  | { ok: true; filters: ListFilters }
  | {
      ok: false;
      code:
        | "invalid_company"
        | "invalid_query"
        | "invalid_gone"
        | "invalid_disqualified"
        | "invalid_filtered"
        | "invalid_status";
      message: string;
    };

interface ListRow {
  id: number;
  companyId: number;
  companyName: string;
  title: string;
  locations: ShortLocations;
  compensation: string | null;
  url: string;
  /** Link text for the posting: the ATS name. */
  postingLabel: string;
  /** UTC date, YYYY-MM-DD. */
  firstSeen: string;
  isNew: boolean;
  /** UTC date, YYYY-MM-DD, or null while the offer is open. */
  goneAt: string | null;
  verdict: OfferListRow["verdict"];
  filterReasons: FilterReason[];
  /** Weighted score from the current criteria, or null when unscored or scored with other criteria. */
  score: number | null;
  /** Names of the disqualifiers that apply; empty when none. */
  disqualifiers: string[];
  status: OfferStatus;
  /** Other listed postings of the same role at the same company, folded into this row. */
  otherPostings: number;
  /** The company's other listed offers, in list order; empty under a company filter. */
  sameCompany: CompanyOffer[];
}

/** An offer listed under its company's best-ranked offer. */
interface CompanyOffer {
  id: number;
  title: string;
  score: number | null;
  isNew: boolean;
  otherPostings: number;
}

export interface ListView {
  rows: ListRow[];
  shown: number;
  newCount: number;
  /** Rejected offers every other filter would list; 0 when they are shown. */
  hiddenByFilter: number;
  lastScan: string | undefined;
}

/** Counted in UTF-16 code units, which is plenty to bound the echoed value. */
const MAX_QUERY_LENGTH = 200;
const DASH = "-";

/** Validate the list's query parameters; only the first value of each is used. */
export function parseListQuery(searchParams: URLSearchParams): ParsedListQuery {
  const filters: ListFilters = { gone: false };

  const company = searchParams.get("company") ?? "";
  if (company !== "") {
    // At most 15 digits keeps the value a safe integer.
    if (!/^[1-9][0-9]{0,14}$/.test(company)) {
      return { ok: false, code: "invalid_company", message: "company must be a positive integer." };
    }
    filters.companyId = Number(company);
  }

  const q = (searchParams.get("q") ?? "").trim();
  if (q.length > MAX_QUERY_LENGTH) {
    return {
      ok: false,
      code: "invalid_query",
      message: "q must be at most 200 characters.",
    };
  }
  if (q !== "") filters.q = q;

  const gone = searchParams.get("gone") ?? "";
  if (gone !== "" && gone !== "1") {
    return { ok: false, code: "invalid_gone", message: "gone must be 1 or empty." };
  }
  filters.gone = gone === "1";

  const disqualified = searchParams.get("disqualified") ?? "";
  if (disqualified !== "" && disqualified !== "1") {
    return {
      ok: false,
      code: "invalid_disqualified",
      message: "disqualified must be 1 or empty.",
    };
  }
  if (disqualified === "1") filters.disqualified = true;

  const filtered = searchParams.get("filtered") ?? "";
  if (filtered !== "" && filtered !== "1") {
    return { ok: false, code: "invalid_filtered", message: "filtered must be 1 or empty." };
  }
  if (filtered === "1") filters.filtered = true;

  const status = searchParams.get("status") ?? "";
  if (status !== "") {
    if (!isStatus(status)) {
      return { ok: false, code: "invalid_status", message: STATUS_MESSAGE };
    }
    filters.status = status;
  }

  return { ok: true, filters };
}

/** Counted in UTF-16 code units, like the text filter. */
const MAX_NOTE_LENGTH = 4000;

type ParsedTrackingForm =
  | { ok: true; status: OfferStatus; note: string }
  | { ok: false; code: "invalid_status" | "invalid_note"; message: string };

/**
 * Validate the offer page's form: `status` and `note` are both required, CR LF in the note
 * becomes LF, only the first value of each field is used and other fields are ignored.
 */
export function parseTrackingForm(params: URLSearchParams): ParsedTrackingForm {
  const status = params.get("status") ?? "";
  if (!isStatus(status)) return { ok: false, code: "invalid_status", message: STATUS_MESSAGE };
  const sent = params.get("note");
  const note = sent?.replaceAll("\r\n", "\n");
  if (note === undefined || note.length > MAX_NOTE_LENGTH) {
    return {
      ok: false,
      code: "invalid_note",
      message: "note is required and must be at most 4000 characters.",
    };
  }
  return { ok: true, status, note };
}

/** The stored locations as a non-empty list of strings, or null when the JSON is anything else. */
function parseLocations(stored: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string")
  ) {
    return null;
  }
  return parsed;
}

export function formatLocations(stored: string): string {
  return parseLocations(stored)?.join(", ") ?? DASH;
}

/** Locations for a list row: at most two shown, how many more, and the full text. */
interface ShortLocations {
  shown: string[];
  more: number;
  /** The stored items joined with commas, or a dash. */
  full: string;
}

const MAX_SHOWN_LOCATIONS = 2;
const MAX_LOCATION_LENGTH = 40;

/** Cut to `MAX_LOCATION_LENGTH` code points, the last one an ellipsis when cut. */
function cut(text: string): string {
  const points = Array.from(text);
  if (points.length <= MAX_LOCATION_LENGTH) return text;
  return `${points.slice(0, MAX_LOCATION_LENGTH - 1).join("")}…`;
}

/**
 * Shorten the stored locations for the list: every item split at `;` (some ATS put a country list
 * in one location), trimmed, empty parts dropped; the first two shown, each cut to 40 code points.
 */
export function shortLocations(stored: string): ShortLocations {
  const items = parseLocations(stored);
  if (items === null) return { shown: [DASH], more: 0, full: DASH };
  const full = items.join(", ");
  const parts = items
    .flatMap((item) => item.split(";"))
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return { shown: [DASH], more: 0, full };
  return {
    shown: parts.slice(0, MAX_SHOWN_LOCATIONS).map(cut),
    more: Math.max(0, parts.length - MAX_SHOWN_LOCATIONS),
    full,
  };
}

const ATS_LABELS = new Map([
  ["ashby", "Ashby"],
  ["greenhouse", "Greenhouse"],
  ["lever", "Lever"],
  ["workable", "Workable"],
]);

/** The ATS's display name, or `Posting` for one this map does not know. */
export function atsLabel(ats: string): string {
  return ATS_LABELS.get(ats) ?? "Posting";
}

/** The rules of the reasons with this outcome, each named once, in stored order. */
export function ruleNames(reasons: FilterReason[], outcome: FilterReason["outcome"]): string[] {
  return [...new Set(reasons.filter((r) => r.outcome === outcome).map((r) => r.rule))];
}

function compare(a: string, b: string): number {
  return a.localeCompare(b, "en");
}

/** The score's disqualifiers; empty when unscored. */
function disqualifiersOf(o: OfferListRow): string[] {
  return o.score === null ? [] : o.score.disqualifiers;
}

/** Postings of one role: same company, same title ignoring case and extra whitespace. */
function roleKey(o: OfferListRow): string {
  return `${String(o.companyId)}\n${o.title.trim().replace(/\s+/g, " ").toLocaleLowerCase("en")}`;
}

/**
 * Filter, order and mark the offers for the list page: highest weighted score first, unscored
 * last, then newest first seen, company and title. Offers the hard filter rejected are counted
 * after every other filter and left out unless `filtered` is set; offers with no verdict are
 * listed. Companies often post one role once per country; listed postings of one role are
 * folded into the first of them in that order, which counts the others. Without a company filter,
 * the other offers of a company are then listed under its first row, so each company has one row.
 */
export function buildList(
  offers: OfferListRow[],
  lastScan: string | undefined,
  filters: ListFilters,
  criteria: readonly CriterionDef[],
): ListView {
  const needle = filters.q?.toLocaleLowerCase("en");
  const matching = offers
    .filter((o) => filters.gone || o.goneAt === null)
    .filter((o) => filters.companyId === undefined || o.companyId === filters.companyId)
    .filter((o) => needle === undefined || o.title.toLocaleLowerCase("en").includes(needle))
    .filter((o) => filters.disqualified === true || disqualifiersOf(o).length === 0)
    .filter((o) =>
      filters.status === undefined ? o.status !== "rejected" : o.status === filters.status,
    );
  const showRejected = filters.filtered === true;
  const hiddenByFilter = showRejected ? 0 : matching.filter((o) => o.verdict === "reject").length;
  const others = new Map<string, number>();
  const rows = matching
    .filter((o) => showRejected || o.verdict !== "reject")
    .map((o) => ({ o, score: o.score === null ? null : weightedScore(o.score.ratings, criteria) }))
    .sort(({ o: a, score: x }, { o: b, score: y }) => {
      if (x !== y) return (y ?? -1) - (x ?? -1);
      if (a.firstSeenAt !== b.firstSeenAt) return a.firstSeenAt < b.firstSeenAt ? 1 : -1;
      return compare(a.companyName, b.companyName) || compare(a.title, b.title);
    })
    .filter(({ o }) => {
      const key = roleKey(o);
      const seen = others.get(key);
      others.set(key, seen === undefined ? 0 : seen + 1);
      return seen === undefined;
    })
    .map(({ o, score }): ListRow => ({
      id: o.id,
      companyId: o.companyId,
      companyName: o.companyName,
      title: o.title,
      locations: shortLocations(o.locations),
      compensation: o.compensation,
      url: o.url,
      postingLabel: atsLabel(o.ats),
      firstSeen: o.firstSeenAt.slice(0, 10),
      // ISO 8601 UTC strings compare correctly as text.
      isNew: lastScan !== undefined && o.firstSeenAt >= lastScan,
      goneAt: o.goneAt === null ? null : o.goneAt.slice(0, 10),
      verdict: o.verdict,
      filterReasons: o.filterReasons,
      score,
      disqualifiers: disqualifiersOf(o),
      status: o.status,
      // The filter above has run over every row, so the count is complete.
      otherPostings: others.get(roleKey(o)) ?? 0,
      sameCompany: [],
    }));
  return {
    rows: filters.companyId === undefined ? groupByCompany(rows) : rows,
    shown: rows.length,
    newCount: rows.filter((r) => r.isNew).length,
    hiddenByFilter,
    lastScan,
  };
}

/** One row per company, its first; the company's later rows move into its `sameCompany`. */
function groupByCompany(rows: ListRow[]): ListRow[] {
  const leaders = new Map<number, ListRow>();
  for (const row of rows) {
    const leader = leaders.get(row.companyId);
    if (leader === undefined) {
      leaders.set(row.companyId, row);
      continue;
    }
    const { id, title, score, isNew, otherPostings } = row;
    leader.sameCompany.push({ id, title, score, isNew, otherPostings });
  }
  return [...leaders.values()];
}

/** The URL when it is an absolute https URL, otherwise null. */
export function postingLink(url: string): string | null {
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}
