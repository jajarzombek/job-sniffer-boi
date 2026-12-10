import fs from "node:fs";
import type { Offer } from "./ats/types.ts";
import { convert, CURRENCY_CODES, type Rates } from "./fx.ts";
import type { RadarConfig } from "./radar.ts";

export interface FilterConfig {
  location: { accept: string[]; unspecified: string[] };
  /** `exclude`: technologies outside the profile's stack; a title naming one is rejected. */
  title: { keywords: string[]; exclude: string[] };
  level: { accept: string[]; exclude: string[] };
}

const SHAPE = {
  location: { accept: "required list", unspecified: "list" },
  title: { keywords: "required list", exclude: "list" },
  level: { accept: "required list", exclude: "list" },
} as const;

/** Reads and validates a filter file; throws an error naming the file and the key path. */
export function loadFilterConfig(file: string): FilterConfig {
  const fail = (reason: string): never => {
    throw new Error(`Invalid filter config ${file}: ${reason}`);
  };
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return fail(`cannot read the file (${(error as Error).message})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return fail(`not valid JSON (${(error as Error).message})`);
  }
  if (!isObject(data)) return fail("must be a JSON object");

  const checkKeys = (
    value: Record<string, unknown>,
    allowed: readonly string[],
    prefix: string,
  ): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) fail(`"${prefix}${key}" is not a known key`);
    }
    for (const key of allowed) {
      if (!(key in value)) fail(`"${prefix}${key}" is missing`);
    }
  };

  checkKeys(data, Object.keys(SHAPE), "");
  for (const [section, keys] of Object.entries(SHAPE)) {
    const value = data[section];
    if (!isObject(value)) return fail(`"${section}" must be an object`);
    checkKeys(value, Object.keys(keys), `${section}.`);
    for (const [key, kind] of Object.entries(keys)) {
      const keyPath = `${section}.${key}`;
      const item = value[key];
      if (!Array.isArray(item)) return fail(`"${keyPath}" must be a list of strings`);
      if (kind === "required list" && item.length === 0) {
        fail(`"${keyPath}" must not be empty`);
      }
      item.forEach((text: unknown, index) => {
        if (typeof text !== "string" || text.trim() === "") {
          fail(`"${keyPath}[${String(index)}]" must be a non-empty string`);
        }
      });
    }
  }
  return data as unknown as FilterConfig;
}

/** What one rule says about one offer. `detail` is short English text, empty on a pass. */
export interface RuleResult {
  outcome: "pass" | "reject" | "unknown";
  detail: string;
}

const PASS: RuleResult = { outcome: "pass", detail: "" };

const MAX_DETAIL = 200;

/** Reason details can embed remote text, so they are cut before they reach the database. */
function clip(text: string): string {
  return text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL - 3)}...`;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Whole-word, case-insensitive match: the term is not glued to a letter or digit on either side. */
function matchesWord(text: string, term: string): boolean {
  const escaped = normalize(term)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/ /g, "\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(normalize(text));
}

export function titleRule(title: string, config: FilterConfig): RuleResult {
  const excluded = config.title.exclude.find((term) => matchesWord(title, term));
  if (excluded !== undefined) {
    return { outcome: "reject", detail: `title matches "${excluded}"` };
  }
  if (config.title.keywords.some((term) => matchesWord(title, term))) return PASS;
  return { outcome: "reject", detail: "no role keyword in the title" };
}

export function levelRule(title: string, config: FilterConfig): RuleResult {
  const excluded = config.level.exclude.find((term) => matchesWord(title, term));
  if (excluded !== undefined) {
    return { outcome: "reject", detail: `title matches "${excluded}"` };
  }
  if (config.level.accept.some((term) => matchesWord(title, term))) return PASS;
  return { outcome: "unknown", detail: "no level in the title" };
}

export function remoteRule(workplaceType: string | null, isRemote: boolean | null): RuleResult {
  const type = (workplaceType ?? "").trim().toLowerCase();
  if (type === "remote") return PASS;
  if (type !== "")
    return { outcome: "reject", detail: clip(`workplace type ${workplaceType ?? ""}`) };
  if (isRemote === true) return PASS;
  if (isRemote === false) return { outcome: "reject", detail: "not marked remote" };
  return { outcome: "unknown", detail: "no workplace type and no remote flag" };
}

export function locationRule(locations: string[], config: FilterConfig): RuleResult {
  if (
    locations.some((location) => config.location.accept.some((term) => matchesWord(location, term)))
  ) {
    return PASS;
  }
  const unspecified = config.location.unspecified.map((term) => normalize(term).toLowerCase());
  if (locations.every((location) => unspecified.includes(normalize(location).toLowerCase()))) {
    return {
      outcome: "unknown",
      detail: locations.length === 0 ? "no locations" : clip(locations.join(", ")),
    };
  }
  return { outcome: "reject", detail: clip(locations.join(", ")) };
}

export interface Compensation {
  currency: string;
  /** The upper bound of the range, in `currency` per `period`. */
  upper: number;
  period: "hour" | "month" | "year";
}

const CURRENCIES: Record<string, string> = {
  "€": "EUR",
  "£": "GBP",
  $: "USD",
  CA$: "CAD",
  A$: "AUD",
  AU$: "AUD",
  zł: "PLN",
};

/** EUR plus the currencies on the ECB daily reference list; other three-letter words are not money. */
const ISO_CODES = CURRENCY_CODES.join("|");

// A `$` right after a letter (R$, S$, NZ$, HK$, MX$) is not USD, so only the bare sign is matched.
const CURRENCY_SOURCE = `CA\\$|AU\\$|A\\$|€|£|(?<![A-Za-z])\\$|zł|\\b(?:${ISO_CODES})\\b`;
const CURRENCY = new RegExp(CURRENCY_SOURCE, "g");
// A number glued to a letter, a digit, `(` or `%` (401(k), 10%, B2B) is not an amount.
const AMOUNT =
  /(?<!\p{N})(\d{1,3}(?:[, ]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)([KkMm](?!\p{L}))?(?![\p{L}\p{N}(%]|[.,]\d)/gu;
/** What may sit between the two ends of a range, on whitespace-normalized text. */
const RANGE_GAP = new RegExp(
  `^ ?(?:${CURRENCY_SOURCE})? ?(?:[-–—]|to) ?(?:${CURRENCY_SOURCE})? ?$`,
);

/** Real summaries are under about 100 characters; a longer one is treated as unreadable. */
const MAX_COMPENSATION_LENGTH = 500;

interface Span {
  start: number;
  end: number;
}

/**
 * Upper bound, currency and period of an Ashby compensation summary, or null when unreadable.
 * The first `•` segment with a currency decides; later segments are never read, so a stipend
 * or bonus further on is not taken for pay. A number is pay only when a currency sits right
 * before or after it, or when it is one end of a range whose other end has a currency.
 */
export function parseCompensation(text: string | null): Compensation | null {
  if (text === null || text.length > MAX_COMPENSATION_LENGTH) return null;
  const segment = text
    .split("•")
    .map(normalize)
    .find((part) => part.search(CURRENCY) !== -1);
  return segment === undefined ? null : parseSegment(segment);
}

function parseSegment(segment: string): Compensation | null {
  const currencies = [...segment.matchAll(CURRENCY)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    code: CURRENCIES[match[0]] ?? match[0],
  }));
  const amounts = [...segment.matchAll(AMOUNT)].map((match) => {
    const value = Number(match[1]?.replace(/[, ]/g, ""));
    const suffix = match[2]?.toLowerCase();
    return {
      start: match.index,
      end: match.index + match[0].length,
      value: suffix === "k" ? value * 1_000 : suffix === "m" ? value * 1_000_000 : value,
    };
  });

  const touches = (left: Span, right: Span): boolean =>
    right.start === left.end || (right.start === left.end + 1 && segment[left.end] === " ");
  const currencyOf = (amount: Span): string | undefined =>
    currencies.find((currency) => touches(currency, amount) || touches(amount, currency))?.code;

  // Group neighbouring amounts into ranges; the first group with a currency attached is the pay.
  const groups: (typeof amounts)[] = [];
  amounts.forEach((amount, index) => {
    const previous = amounts[index - 1];
    const group = groups.at(-1);
    if (previous && group && RANGE_GAP.test(segment.slice(previous.end, amount.start))) {
      group.push(amount);
    } else {
      groups.push([amount]);
    }
  });
  for (const group of groups) {
    const currency = group.map(currencyOf).find((code) => code !== undefined);
    if (currency === undefined) continue;

    const upper = Math.max(...group.map((amount) => amount.value));
    if (!Number.isFinite(upper) || upper <= 0) return null;
    const lower = segment.toLowerCase();
    const period = /\/\s*(h|hr|hour)\b|per hour|an hour|hourly/.test(lower)
      ? "hour"
      : /\/\s*(mo|month)\b|per month|a month|monthly/.test(lower)
        ? "month"
        : "year";
    return { currency, upper, period };
  }
  return null;
}

const HOURS_PER_YEAR = 2080;
const PERIODS_PER_YEAR = { hour: HOURS_PER_YEAR, month: 12, year: 1 } as const;

/**
 * Rejects an offer whose upper bound, per year in the radar currency, is below the radar minimum.
 * An offer in the radar currency needs no rates; otherwise it is converted through EUR.
 */
export function salaryRule(
  compensation: string | null,
  radar: Pick<RadarConfig, "currency" | "salary">,
  rates: Rates | null,
): RuleResult {
  const parsed = parseCompensation(compensation);
  if (parsed === null) {
    return {
      outcome: "unknown",
      detail: compensation === null ? "no compensation" : "compensation not readable",
    };
  }
  const { currency } = radar;
  const amount = convert(parsed.upper, parsed.currency, currency, rates);
  if (amount === null) {
    // Name the side without a rate: the offer's currency first, else the radar currency.
    const missing =
      parsed.currency !== "EUR" && rates?.[parsed.currency] === undefined
        ? parsed.currency
        : currency;
    return { outcome: "unknown", detail: `no ${missing} rate` };
  }

  const perYear = amount * PERIODS_PER_YEAR[parsed.period];
  const minimum = radar.salary.minPerYear;
  if (perYear < minimum) {
    return {
      outcome: "reject",
      detail: `${String(Math.round(perYear))} ${currency}/year below ${String(minimum)}`,
    };
  }
  return PASS;
}

type Rule = "remote" | "location" | "title" | "level" | "salary";

interface Reason {
  rule: Rule;
  outcome: "reject" | "unknown";
  detail: string;
}

export interface FilterResult {
  verdict: "pass" | "reject";
  reasons: Reason[];
}

/**
 * Runs all five rules, in a fixed order, even after a reject. Reasons list only the rules that did
 * not pass cleanly; the verdict is `reject` when at least one rule rejected. `rates` is null when
 * the ECB request failed.
 */
export function filterOffer(
  offer: Pick<Offer, "title" | "workplaceType" | "isRemote" | "locations" | "compensation">,
  config: FilterConfig,
  radar: Pick<RadarConfig, "currency" | "salary">,
  rates: Rates | null,
): FilterResult {
  const results: [Rule, RuleResult][] = [
    ["remote", remoteRule(offer.workplaceType, offer.isRemote)],
    ["location", locationRule(offer.locations, config)],
    ["title", titleRule(offer.title, config)],
    ["level", levelRule(offer.title, config)],
    ["salary", salaryRule(offer.compensation, radar, rates)],
  ];
  const reasons: Reason[] = [];
  for (const [rule, { outcome, detail }] of results) {
    if (outcome !== "pass") reasons.push({ rule, outcome, detail });
  }
  const verdict = reasons.some((reason) => reason.outcome === "reject") ? "reject" : "pass";
  return { verdict, reasons };
}
