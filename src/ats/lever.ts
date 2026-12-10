import { htmlToText } from "./html.ts";
import {
  amountRange,
  type Fields,
  isObject,
  optionalText,
  parseJsonBody,
  requiredHttpsUrl,
  requiredString,
  UnexpectedShapeError,
  uniqueNames,
} from "./shape.ts";
import type { FetchOffers, Offer } from "./types.ts";

// `unspecified` and anything else is absent: the remote rule rejects every non-empty value but "remote".
const WORKPLACE_TYPES = new Map([
  ["remote", "Remote"],
  ["hybrid", "Hybrid"],
  ["onsite", "OnSite"],
]);

/** The posting's location first, then its other locations; trimmed, and a repeat (any case) is dropped. */
function locationsOf(categories: Fields): string[] {
  const others: unknown[] = Array.isArray(categories.allLocations) ? categories.allLocations : [];
  return uniqueNames([categories.location, ...others]);
}

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

// Only the intervals `parseCompensation` reads correctly; per-day, per-week and others stay null (IMP-016).
const PERIOD_SUFFIX = new Map([
  ["per-year-salary", ""],
  ["per-month-salary", " per month"],
  ["per-hour-wage", " per hour"],
]);

/** `EUR 90000 – 120000`, plus ` per month` or ` per hour`, the form `parseCompensation` reads. */
function compensationOf(posting: Fields): string | null {
  const range = posting.salaryRange;
  if (!isObject(range)) return null;
  const currency = optionalText(range.currency);
  const suffix = typeof range.interval === "string" ? PERIOD_SUFFIX.get(range.interval) : undefined;
  const min = finiteNumber(range.min);
  const max = finiteNumber(range.max);
  const amounts = amountRange(min, max);
  if (currency === null || suffix === undefined || amounts === null) return null;
  return `${currency} ${amounts}${suffix}`;
}

function publishedAtOf(createdAt: unknown): string | null {
  const ms = finiteNumber(createdAt);
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The plain description, then each list as its heading and plain content, then the closing text. */
function descriptionOf(posting: Fields): string | null {
  const parts: (string | null)[] = [optionalText(posting.descriptionPlain)];
  if (Array.isArray(posting.lists)) {
    for (const list of posting.lists) {
      if (!isObject(list)) continue;
      const heading = optionalText(list.text);
      const content =
        typeof list.content === "string" ? optionalText(htmlToText(list.content)) : null;
      parts.push(
        heading !== null && content !== null ? `${heading}\n${content}` : (heading ?? content),
      );
    }
  }
  parts.push(optionalText(posting.additionalPlain));
  const text = parts.filter((part) => part !== null).join("\n\n");
  return text === "" ? null : text;
}

function toOffer(posting: unknown, index: number): Offer {
  const path = `postings[${String(index)}]`;
  if (!isObject(posting)) throw new UnexpectedShapeError(`${path} must be an object`);
  const atsId = requiredString(posting, path, "id");
  const title = requiredString(posting, path, "text");
  const url = requiredHttpsUrl(posting, path, "hostedUrl");
  const categories = isObject(posting.categories) ? posting.categories : {};
  const workplaceType = typeof posting.workplaceType === "string" ? posting.workplaceType : "";
  return {
    ats: "lever",
    atsId,
    title,
    department: optionalText(categories.department),
    team: optionalText(categories.team),
    employmentType: optionalText(categories.commitment),
    workplaceType: WORKPLACE_TYPES.get(workplaceType) ?? null,
    isRemote: null,
    locations: locationsOf(categories),
    url,
    publishedAt: publishedAtOf(posting.createdAt),
    compensation: compensationOf(posting),
    description: descriptionOf(posting),
  };
}

/** Reads a company's offers from the public Lever postings API in one request. */
export const fetchOffers: FetchOffers = async (company, fetchText) => {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(company.slug)}?mode=json`;
  const data = parseJsonBody(await fetchText(url));
  if (!Array.isArray(data)) throw new UnexpectedShapeError("body must be an array");
  return data.map(toOffer);
};
