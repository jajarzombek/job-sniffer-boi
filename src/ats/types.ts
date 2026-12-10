import type { FetchText } from "../fetch.ts";

/** One open offer as read from a company's ATS. Identity is `ats` plus `atsId`. */
export interface Offer {
  ats: string;
  atsId: string;
  title: string;
  department: string | null;
  team: string | null;
  employmentType: string | null;
  workplaceType: string | null;
  isRemote: boolean | null;
  /** Primary location first, then the secondary ones. */
  locations: string[];
  url: string;
  publishedAt: string | null;
  /** The ATS's own compensation summary, verbatim. */
  compensation: string | null;
  /** Plain-text description. */
  description: string | null;
}

/** The one shape every ATS adapter shares. Throws on a failed fetch or an unexpected response. */
export type FetchOffers = (company: { slug: string }, fetchText: FetchText) => Promise<Offer[]>;
