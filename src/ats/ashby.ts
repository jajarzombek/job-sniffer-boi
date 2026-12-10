import {
  type Fields,
  isObject,
  optionalText,
  parseJsonBody,
  requiredString,
  requiredHttpsUrl,
  UnexpectedShapeError,
  uniqueNames,
} from "./shape.ts";
import type { FetchOffers, Offer } from "./types.ts";

function requiredBoolean(job: Fields, path: string, field: string): boolean {
  const value = job[field];
  if (typeof value !== "boolean") {
    throw new UnexpectedShapeError(`${path}.${field} must be a boolean`);
  }
  return value;
}

function locationsOf(job: Fields): string[] {
  const secondary = Array.isArray(job.secondaryLocations) ? job.secondaryLocations : [];
  const all: unknown[] = [
    job.location,
    ...secondary.map((entry) => (isObject(entry) ? entry.location : undefined)),
  ];
  return uniqueNames(all);
}

function toOffer(job: unknown, index: number): Offer | null {
  const path = `jobs[${String(index)}]`;
  if (!isObject(job)) throw new UnexpectedShapeError(`${path} must be an object`);
  const atsId = requiredString(job, path, "id");
  const title = requiredString(job, path, "title");
  const url = requiredHttpsUrl(job, path, "jobUrl");
  if (!requiredBoolean(job, path, "isListed")) return null;
  const compensation = isObject(job.compensation) ? job.compensation.compensationTierSummary : null;
  return {
    ats: "ashby",
    atsId,
    title,
    department: optionalText(job.department),
    team: optionalText(job.team),
    employmentType: optionalText(job.employmentType),
    workplaceType: optionalText(job.workplaceType),
    isRemote: typeof job.isRemote === "boolean" ? job.isRemote : null,
    locations: locationsOf(job),
    url,
    publishedAt: optionalText(job.publishedAt),
    compensation: optionalText(compensation),
    description: optionalText(job.descriptionPlain),
  };
}

/** Reads a company's listed offers from the public Ashby job board API. */
export const fetchOffers: FetchOffers = async (company, fetchText) => {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.slug)}?includeCompensation=true`;
  const body = await fetchText(url);
  const data = parseJsonBody(body);
  const jobs = isObject(data) ? data.jobs : undefined;
  if (!Array.isArray(jobs)) throw new UnexpectedShapeError("jobs must be an array");
  return jobs.map(toOffer).filter((offer) => offer !== null);
};
