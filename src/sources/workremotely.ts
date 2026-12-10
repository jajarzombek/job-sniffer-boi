import { isObject } from "../ats/shape.ts";
import { type Source, SourceShapeError, toCompanies } from "./types.ts";

const SITE = "https://workremotely.eu";

/** Coverage that includes any European country without naming it in `eligible`. */
const OPEN_COVERAGE = new Set(["eu_wide", "emea", "worldwide"]);

/**
 * Open to the country the way the site's country pages decide it: the country code is among the
 * eligible countries, or the job is EU-wide, EMEA or worldwide.
 */
function openTo(job: Record<string, unknown>, countryCode: string): boolean {
  const { eligible, eu_status: coverage } = job;
  if (Array.isArray(eligible) && eligible.includes(countryCode)) return true;
  return typeof coverage === "string" && OPEN_COVERAGE.has(coverage);
}

function jobsOf(body: string): unknown[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new SourceShapeError("the job list is not JSON");
  }
  const jobs = isObject(data) ? data.jobs : undefined;
  if (!Array.isArray(jobs)) throw new SourceShapeError("no jobs array in the job list");
  return jobs;
}

/**
 * WorkRemotely.eu: the JSON list behind its pages, every job in one response. A country page
 * shows the first 30 and loads the rest by script, so the list is read and filtered here.
 */
export const workRemotely: Source = {
  name: "workremotely",
  label: "WorkRemotely.eu",
  url: `${SITE}/api/jobs`,
  parse: (body, country) =>
    toCompanies(
      jobsOf(body).flatMap((job, index) => {
        const company = isObject(job) ? job.company : undefined;
        if (!isObject(job) || typeof company !== "string") {
          throw new SourceShapeError(`jobs[${String(index)}].company must be a string`);
        }
        if (!openTo(job, country.code)) return [];
        // The site's own redirect to the posting, named by the job id.
        const link = typeof job.id === "string" ? `${SITE}/go/${encodeURIComponent(job.id)}` : null;
        return [{ name: company, link }];
      }),
    ),
};
