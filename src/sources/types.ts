import { isControl } from "../printable.ts";
import type { RadarConfig } from "../radar.ts";

export const SOURCE_NAMES = ["workremotely", "europeanremote", "justjoinit"] as const;

export type SourceName = (typeof SOURCE_NAMES)[number];

/** A company named on a source page; `link` is an absolute https URL or null. */
export interface SourceCompany {
  name: string;
  link: string | null;
}

/** The source answered, but not with the page structure the parser knows. */
export class SourceShapeError extends Error {
  constructor(detail: string) {
    super(`Unexpected page shape: ${detail}`);
    this.name = "SourceShapeError";
  }
}

/** One job aggregator: where to read it and how to take company names from the body. */
export interface Source {
  name: SourceName;
  label: string;
  url: string;
  /**
   * Pure; throws `SourceShapeError` only where the body has a structure to check. A source that
   * lists jobs per country keeps those open to `country`; the others ignore it.
   */
  parse: (body: string, country: RadarConfig["country"]) => SourceCompany[];
}

const MAX_NAME_LENGTH = 100;

const withoutControls = (text: string): string =>
  Array.from(text)
    .filter((char) => !isControl(char))
    .join("");

function httpsLink(value: string | null): string | null {
  if (value === null || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" ? url.href : null;
}

/**
 * Cleans raw entries into companies: control characters removed, names trimmed, entries with no
 * letter or digit or over 100 characters dropped, a repeated name kept once with its first link.
 */
export function toCompanies(
  entries: readonly { name: string; link: string | null }[],
): SourceCompany[] {
  const seen = new Set<string>();
  const companies: SourceCompany[] = [];
  for (const entry of entries) {
    const name = withoutControls(entry.name).trim();
    if (!/[\p{L}\p{N}]/u.test(name) || name.length > MAX_NAME_LENGTH || seen.has(name)) continue;
    seen.add(name);
    companies.push({ name, link: httpsLink(entry.link) });
  }
  return companies;
}
