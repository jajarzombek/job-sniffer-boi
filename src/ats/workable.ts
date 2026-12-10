import { htmlToText } from "./html.ts";
import {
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

/** The non-empty parts joined with commas; null when there are none. */
function placeOf(...parts: unknown[]): string | null {
  const names = parts.map((part) => (typeof part === "string" ? part.trim() : "")).filter(Boolean);
  return names.length === 0 ? null : names.join(", ");
}

/** Visible `locations[]` entries as `city, region, country`; without the array, `city, state, country`. */
function locationsOf(job: Fields): string[] {
  if (!Array.isArray(job.locations)) {
    const place = placeOf(job.city, job.state, job.country);
    return place === null ? [] : [place];
  }
  return uniqueNames(
    job.locations.map((entry) =>
      !isObject(entry) || entry.hidden === true
        ? null
        : placeOf(entry.city, entry.region, entry.country),
    ),
  );
}

function toOffer(job: unknown, index: number): Offer {
  const path = `jobs[${String(index)}]`;
  if (!isObject(job)) throw new UnexpectedShapeError(`${path} must be an object`);
  const atsId = requiredString(job, path, "shortcode");
  const title = requiredString(job, path, "title");
  const url = requiredHttpsUrl(job, path, "url");
  const description =
    typeof job.description === "string" ? optionalText(htmlToText(job.description)) : null;
  return {
    ats: "workable",
    atsId,
    title,
    department: optionalText(job.department),
    team: null,
    employmentType: optionalText(job.employment_type),
    workplaceType: null,
    isRemote: typeof job.telecommuting === "boolean" ? job.telecommuting : null,
    locations: locationsOf(job),
    url,
    publishedAt: optionalText(job.published_on),
    compensation: null,
    description,
  };
}

/** Reads a company's offers from the public Workable widget API in one request. */
export const fetchOffers: FetchOffers = async (company, fetchText) => {
  const url = `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(company.slug)}?details=true`;
  const data = parseJsonBody(await fetchText(url));
  if (!isObject(data) || !Array.isArray(data.jobs)) {
    throw new UnexpectedShapeError("body must be an object with a jobs array");
  }
  return data.jobs.map(toOffer);
};
