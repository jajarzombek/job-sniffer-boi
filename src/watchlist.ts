import fs from "node:fs";

export const SUPPORTED_ATS = ["ashby", "greenhouse", "lever", "workable"] as const;

export interface WatchlistEntry {
  name: string;
  ats: (typeof SUPPORTED_ATS)[number];
  slug: string;
}

/** Reads and validates a watchlist file; throws an error naming the file, entry index and reason. */
export function loadWatchlist(file: string): WatchlistEntry[] {
  const fail = (reason: string): never => {
    throw new Error(`Invalid watchlist ${file}: ${reason}`);
  };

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
  if (!Array.isArray(data)) return fail("must be a JSON array of entries");

  const seen = new Map<string, number>();
  return data.map((entry: unknown, index): WatchlistEntry => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return fail(`entry ${String(index)}: must be an object`);
    }
    const fields = entry as Record<string, unknown>;
    const text = (field: "name" | "slug"): string => {
      const value = fields[field];
      if (typeof value === "string" && value.trim() !== "") return value;
      return fail(`entry ${String(index)}: "${field}" must be a non-empty string`);
    };
    const name = text("name");
    const slug = text("slug");
    if (/^\.+$/.test(slug)) {
      return fail(`entry ${String(index)}: "slug" must not be only dots`);
    }
    const ats = SUPPORTED_ATS.find((known) => known === fields.ats);
    if (!ats) {
      return fail(
        `entry ${String(index)}: unsupported ATS ${JSON.stringify(fields.ats)} (supported: ${SUPPORTED_ATS.join(", ")})`,
      );
    }
    const key = `${ats}\u0000${slug.toLowerCase()}`;
    const first = seen.get(key);
    if (first !== undefined) {
      return fail(
        `entry ${String(index)}: duplicate of entry ${String(first)} (${ats}, ${JSON.stringify(slug)})`,
      );
    }
    seen.set(key, index);
    return { name, ats, slug };
  });
}
