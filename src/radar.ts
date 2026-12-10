import fs from "node:fs";
import { CURRENCY_CODES } from "./fx.ts";

/** The shared radar configuration: one country, its currency and the salary values in it. */
export interface RadarConfig {
  /** `code`: ISO 3166-1 alpha-2 in capitals; `name`: the English name used in prompts. */
  country: { code: string; name: string };
  /** EUR or a currency on the ECB reference list. */
  currency: string;
  salary: { minPerYear: number; targetPerYear: number };
}

/** Reads and validates `radar.json`; throws an error naming the file, the key and the reason. */
export function loadRadarConfig(file: string): RadarConfig {
  const fail = (reason: string): never => {
    throw new Error(`Invalid radar config ${file}: ${reason}`);
  };
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const checkKeys = (
    value: Record<string, unknown>,
    allowed: readonly string[],
    prefix: string,
  ): void => {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) fail(`"${prefix}${key}" is not a known key`);
    }
    for (const key of allowed) {
      if (!(key in value)) fail(`"${prefix}${key}" is missing`);
    }
  };
  const isPositive = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;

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
  if (!isObject(data)) return fail("must be a JSON object");
  checkKeys(data, ["country", "currency", "salary"], "");

  const { country, currency, salary } = data;
  if (!isObject(country)) return fail(`"country" must be an object`);
  checkKeys(country, ["code", "name"], "country.");
  if (typeof country.code !== "string" || !/^[A-Z]{2}$/.test(country.code)) {
    fail(`"country.code" must be two capital letters (ISO 3166-1 alpha-2)`);
  }
  if (typeof country.name !== "string" || country.name.trim() === "") {
    fail(`"country.name" must be a non-empty string`);
  }

  if (!CURRENCY_CODES.some((code) => code === currency)) {
    fail(`"currency" must be EUR or on the ECB reference list`);
  }

  if (!isObject(salary)) return fail(`"salary" must be an object`);
  checkKeys(salary, ["minPerYear", "targetPerYear"], "salary.");
  const { minPerYear, targetPerYear } = salary;
  if (!isPositive(minPerYear)) return fail(`"salary.minPerYear" must be a positive number`);
  if (!isPositive(targetPerYear)) return fail(`"salary.targetPerYear" must be a positive number`);
  if (targetPerYear < minPerYear) {
    fail(`"salary.targetPerYear" must not be below the minimum`);
  }
  return data as unknown as RadarConfig;
}
