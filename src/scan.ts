import type { DatabaseSync } from "node:sqlite";
import { fetchOffers as fetchAshbyOffers } from "./ats/ashby.ts";
import { fetchOffers as fetchGreenhouseOffers } from "./ats/greenhouse.ts";
import { fetchOffers as fetchLeverOffers } from "./ats/lever.ts";
import { fetchOffers as fetchWorkableOffers } from "./ats/workable.ts";
import { UnexpectedShapeError } from "./ats/shape.ts";
import type { FetchOffers, Offer } from "./ats/types.ts";
import { discover, type DiscoveryConfig, type DiscoveryResult } from "./discovery.ts";
import {
  finishScan,
  inTransaction,
  markOfferGone,
  startScan,
  storedOffers,
  storedScore,
  upsertCompany,
  upsertOffer,
  watchedDiscovered,
} from "./db.ts";
import { FetchError, type FetchText } from "./fetch.ts";
import { filterOffer, type FilterConfig } from "./filter.ts";
import { fetchRates, RatesShapeError, type Rates } from "./fx.ts";
import type { RunClaude } from "./claude.ts";
import { printable } from "./printable.ts";
import { syncResearchQueue } from "./research.ts";
import type { RadarConfig } from "./radar.ts";
import { scoreOffers, weightedScore, type ScoreConfig, type ScoringFailure } from "./score.ts";
import type { Section } from "./sections.ts";
import type { WatchlistEntry } from "./watchlist.ts";

const ADAPTERS: Record<WatchlistEntry["ats"], FetchOffers> = {
  ashby: fetchAshbyOffers,
  greenhouse: fetchGreenhouseOffers,
  lever: fetchLeverOffers,
  workable: fetchWorkableOffers,
};

interface OfferRef {
  title: string;
  url: string;
  /** The weighted score, on new and reappeared offers that have one. */
  score?: number;
}

/** A new or reappeared offer before scoring: `atsId` finds its score afterwards. */
interface PendingRef extends OfferRef {
  ats: string;
  atsId: string;
}

type CompanyResult = WatchlistEntry &
  (
    | {
        status: "read";
        /** Offers on the board. */
        open: number;
        /** Open offers with verdict `pass`. */
        pass: number;
        /** New or reappeared offers with verdict `reject`: counted, never listed. */
        rejected: number;
        /** The lists hold only passing offers; `gone` holds offers whose last verdict was not `reject`. */
        new: OfferRef[];
        gone: OfferRef[];
        back: OfferRef[];
      }
    | { status: "failed"; reason: string }
  );

export interface ScanResult {
  /** In watchlist order; offers in each list sorted by title. */
  companies: CompanyResult[];
  /** The ECB rates request: when it failed, salaries outside the radar currency were `unknown`. */
  rates: { status: "read"; date: string } | { status: "failed"; reason: string };
  scoring: {
    scored: number;
    waiting: number;
    /** New or reappeared passing offers left out of the lists because a score disqualifies them. */
    disqualified: number;
    /** Offers whose scoring call failed. */
    failures: ScoringFailure[];
    /** `profile.md` was missing or empty: nothing was scored. */
    profileMissing: boolean;
  };
  /** Companies on the research queue after the scan; the scan makes no research call. */
  research: { queued: number };
  /** Sources read, names stored and companies verified before the company loop. */
  discovery: DiscoveryResult;
  /**
   * 0 when the rates, every source, verification, company and scoring call succeeded, 2 when one
   * failed.
   */
  exitCode: 0 | 2;
}

interface ScanOptions {
  watchlist: WatchlistEntry[];
  fetchText: FetchText;
  db: DatabaseSync;
  filter: FilterConfig;
  /** Country, currency and salary values from `radar.json`. */
  radar: RadarConfig;
  /** ISO 8601 UTC time. */
  now: () => string;
  /** Recorded in `scans`: whether this run reads recorded fixtures. */
  fixtures?: boolean;
  runClaude: RunClaude;
  scoreConfig: ScoreConfig;
  /** The extra dossier sections of `research.json`, part of the research queue's hashes. */
  extras: readonly Section[];
  /** The text of `profile.md`; null when it is missing or empty. */
  profile: string | null;
  /** Progress lines (verification, board reads, scoring) and failures are logged here. */
  stderr: (text: string) => void;
  discoveryConfig: DiscoveryConfig;
}

const byTitle = (a: OfferRef, b: OfferRef) => a.title.localeCompare(b.title, "en");
const ref = ({ title, url }: OfferRef): OfferRef => ({ title, url });
const pending = ({ title, url, ats, atsId }: Offer): PendingRef => ({ title, url, ats, atsId });

/**
 * Fetches the ECB rates, runs discovery (sources, verification, board checks), then reads the
 * board of every watchlist company and every watched discovered company in turn and stores the
 * diff and each offer's hard-filter verdict, one transaction per company. A board that cannot be read is
 * reported and leaves that company's rows untouched; a failed rates request is reported and makes
 * salaries outside the radar currency `unknown`. Any other error ends the scan (recorded with exit code 1) and is
 * rethrown.
 */
export async function runScan({
  watchlist,
  fetchText,
  db,
  filter,
  radar,
  now,
  fixtures = false,
  runClaude,
  scoreConfig,
  extras,
  profile,
  stderr,
  discoveryConfig,
}: ScanOptions): Promise<ScanResult> {
  const scanId = startScan(db, now(), fixtures);
  try {
    const { rates, outcome } = await readRates(fetchText);
    const discovery = await discover({
      db,
      fetchText,
      runClaude,
      readBoard: (entry) => ADAPTERS[entry.ats](entry, fetchText),
      config: discoveryConfig,
      watchlist,
      country: radar.country,
      now,
      stderr,
    });
    const read: ReadCompany[] = [];
    const toRead = withDiscovered(watchlist, watchedDiscovered(db));
    for (const [index, entry] of toRead.entries()) {
      stderr(
        `Reading ${entry.ats}/${printable(entry.slug)} (${String(index + 1)}/${String(toRead.length)})...\n`,
      );
      read.push(await scanCompany(entry, fetchText, db, now, filter, radar, rates));
    }
    const { scored, waiting, failures, profileMissing } = await scoreOffers({
      db,
      runClaude,
      profile,
      config: scoreConfig,
      radar,
      now,
      stderr,
    });
    const queued = syncResearchQueue({ db, profile, country: radar.country, extras, now });
    let disqualified = 0;
    /** Drops disqualified offers (counting them) and attaches the weighted score. */
    const withScores = (refs: PendingRef[]): OfferRef[] =>
      refs.flatMap(({ title, url, ats, atsId }) => {
        const score = storedScore(db, ats, atsId);
        if (score === undefined) return [{ title, url }];
        if (score.disqualified) {
          disqualified++;
          return [];
        }
        // A score made with other criteria has no weighted score until it is rescored.
        const weighted = weightedScore(score.ratings, scoreConfig.criteria);
        return [weighted === null ? { title, url } : { title, url, score: weighted }];
      });
    const companies: CompanyResult[] = read.map((company) =>
      company.status === "read"
        ? { ...company, new: withScores(company.new), back: withScores(company.back) }
        : company,
    );
    const failed =
      outcome.status === "failed" ||
      companies.some((c) => c.status === "failed") ||
      failures.length > 0 ||
      profileMissing ||
      discovery.failures.length > 0;
    const exitCode = failed ? 2 : 0;
    finishScan(db, scanId, now(), exitCode);
    return {
      companies,
      rates: outcome,
      scoring: { scored, waiting, disqualified, failures, profileMissing },
      research: { queued },
      discovery,
      exitCode,
    };
  } catch (error) {
    finishScan(db, scanId, now(), 1);
    throw error;
  }
}

/** The watchlist, then each watched discovered company whose board (ATS, slug in any case) is new. */
function withDiscovered(
  watchlist: readonly WatchlistEntry[],
  discovered: readonly WatchlistEntry[],
): WatchlistEntry[] {
  const boardKey = (entry: WatchlistEntry) => `${entry.ats}\u0000${entry.slug.toLowerCase()}`;
  const seen = new Set(watchlist.map(boardKey));
  const added = discovered.filter((entry) => {
    if (seen.has(boardKey(entry))) return false;
    seen.add(boardKey(entry));
    return true;
  });
  return [...watchlist, ...added];
}

/** A company result before scoring: new and back offers still carry their identity. */
type ReadCompany =
  | Exclude<CompanyResult, { status: "read" }>
  | (Omit<Extract<CompanyResult, { status: "read" }>, "new" | "back"> & {
      new: PendingRef[];
      back: PendingRef[];
    });

async function readRates(
  fetchText: FetchText,
): Promise<{ rates: Rates | null; outcome: ScanResult["rates"] }> {
  try {
    const { date, rates } = await fetchRates(fetchText);
    return { rates, outcome: { status: "read", date } };
  } catch (error) {
    if (error instanceof FetchError || error instanceof RatesShapeError) {
      return { rates: null, outcome: { status: "failed", reason: error.message } };
    }
    throw error;
  }
}

async function scanCompany(
  entry: WatchlistEntry,
  fetchText: FetchText,
  db: DatabaseSync,
  now: () => string,
  filter: FilterConfig,
  radar: RadarConfig,
  rates: Rates | null,
): Promise<ReadCompany> {
  let offers: Offer[];
  try {
    offers = await ADAPTERS[entry.ats](entry, fetchText);
  } catch (error) {
    if (error instanceof FetchError || error instanceof UnexpectedShapeError) {
      return { ...entry, status: "failed", reason: error.message };
    }
    throw error;
  }

  const time = now();
  return inTransaction(db, () => {
    const companyId = upsertCompany(db, entry, time);
    const stored = new Map(storedOffers(db, companyId).map((offer) => [offer.atsId, offer]));
    const seen = new Map(offers.map((offer) => [offer.atsId, offer]));
    const added: PendingRef[] = [];
    const back: PendingRef[] = [];
    const gone: OfferRef[] = [];
    let pass = 0;
    let rejected = 0;

    for (const offer of seen.values()) {
      const before = stored.get(offer.atsId);
      const result = filterOffer(offer, filter, radar, rates);
      const isNew = before === undefined;
      const isBack = before !== undefined && before.goneAt !== null;
      if (result.verdict === "pass") {
        pass++;
        if (isNew) added.push(pending(offer));
        else if (isBack) back.push(pending(offer));
      } else if (isNew || isBack) {
        rejected++;
      }
      upsertOffer(db, companyId, offer, time, result);
    }
    for (const offer of stored.values()) {
      if (offer.goneAt === null && !seen.has(offer.atsId)) {
        markOfferGone(db, offer.id, time);
        if (offer.filterVerdict !== "reject") gone.push(ref(offer));
      }
    }

    return {
      ...entry,
      status: "read",
      open: seen.size,
      pass,
      rejected,
      new: added.sort(byTitle),
      gone: gone.sort(byTitle),
      back: back.sort(byTitle),
    };
  });
}
