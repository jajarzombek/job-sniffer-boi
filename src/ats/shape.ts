/** The board answered, but not with the job board JSON we expect. */
export class UnexpectedShapeError extends Error {
  constructor(detail: string) {
    super(`Unexpected response shape: ${detail}`);
    this.name = "UnexpectedShapeError";
  }
}

export type Fields = Record<string, unknown>;

export function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new UnexpectedShapeError("body is not JSON");
  }
}

export const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const optionalText = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

export function requiredString(job: Fields, path: string, field: string): string {
  const value = job[field];
  if (typeof value !== "string")
    throw new UnexpectedShapeError(`${path}.${field} must be a string`);
  return value;
}

export function requiredHttpsUrl(job: Fields, path: string, field: string): string {
  const value = requiredString(job, path, field);
  if (!URL.canParse(value) || new URL(value).protocol !== "https:") {
    throw new UnexpectedShapeError(`${path}.${field} must be an https URL`);
  }
  return value;
}

/** Trimmed non-empty strings in order; a repeat in any case is dropped and the first spelling kept. */
export function uniqueNames(names: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of names) {
    const name = typeof entry === "string" ? entry.trim() : "";
    if (name !== "" && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  return result;
}

/** `min – max`, or the one amount given; null when both are null. */
export function amountRange(min: number | null, max: number | null): string | null {
  if (min !== null && max !== null) return `${String(min)} – ${String(max)}`;
  const only = min ?? max;
  return only === null ? null : String(only);
}
