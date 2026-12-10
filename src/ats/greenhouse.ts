import { decodeEntities, htmlToText } from "./html.ts";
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

function requiredId(job: Fields, path: string): string {
  const id = job.id;
  if (typeof id !== "number" || !Number.isFinite(id)) {
    throw new UnexpectedShapeError(`${path}.id must be a number`);
  }
  return String(id);
}

function namesOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const name = isObject(entry) ? optionalText(entry.name) : null;
    return name === null ? [] : [name];
  });
}

/** The job's location first, then its offices; trimmed, and a repeat (any case) is dropped. */
function locationsOf(job: Fields): string[] {
  const location = isObject(job.location) ? namesOf([job.location]) : [];
  return uniqueNames([...location, ...namesOf(job.offices)]);
}

const centsToUnits = (cents: unknown): number | null =>
  typeof cents === "number" && Number.isFinite(cents) ? cents / 100 : null;

/** Each range as `USD 150000 – 200000`, the form `parseCompensation` reads; Greenhouse gives no period. */
function compensationOf(job: Fields): string | null {
  if (!Array.isArray(job.pay_input_ranges)) return null;
  const ranges = job.pay_input_ranges.flatMap((range) => {
    if (!isObject(range)) return [];
    const currency = optionalText(range.currency_type);
    const min = centsToUnits(range.min_cents);
    const max = centsToUnits(range.max_cents);
    const amounts = amountRange(min, max);
    return currency === null || amounts === null ? [] : [`${currency} ${amounts}`];
  });
  return ranges.length === 0 ? null : ranges.join(" • ");
}

// A negated form ("Non-remote", "No remote") or hybrid wording is not a remote statement.
const NEGATED_REMOTE = /\b(?:non|not|no)[-\s]+remote\b/i;
const HYBRID = /\bhybrid\b/i;

function isRemoteLocation(location: string): boolean {
  return /\bremote\b/i.test(location) && !NEGATED_REMOTE.test(location) && !HYBRID.test(location);
}

function toOffer(job: unknown, index: number): Offer {
  const path = `jobs[${String(index)}]`;
  if (!isObject(job)) throw new UnexpectedShapeError(`${path} must be an object`);
  const atsId = requiredId(job, path);
  const title = requiredString(job, path, "title");
  const url = requiredHttpsUrl(job, path, "absolute_url");
  const locations = locationsOf(job);
  const content = optionalText(job.content);
  return {
    ats: "greenhouse",
    atsId,
    title,
    department: namesOf(job.departments)[0] ?? null,
    team: null,
    employmentType: null,
    workplaceType: null,
    // A remote word is the board's own statement; its absence says nothing, so null, not false.
    isRemote: locations.some(isRemoteLocation) ? true : null,
    locations,
    url,
    publishedAt: optionalText(job.first_published),
    compensation: compensationOf(job),
    // `content` is HTML whose markup is itself entity-escaped: decode once, then strip tags.
    description: content === null ? null : optionalText(htmlToText(decodeEntities(content))),
  };
}

/** Reads a company's offers from the public Greenhouse job board API in one request. */
export const fetchOffers: FetchOffers = async (company, fetchText) => {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company.slug)}/jobs?content=true&pay_transparency=true`;
  const data = parseJsonBody(await fetchText(url));
  const jobs = isObject(data) ? data.jobs : undefined;
  if (!Array.isArray(jobs)) throw new UnexpectedShapeError("jobs must be an array");
  return jobs.map(toOffer);
};
