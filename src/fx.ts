import type { FetchText } from "./fetch.ts";

export const ECB_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

/** EUR plus the currencies on the ECB daily reference list, as ISO 4217 codes. */
export const CURRENCY_CODES = [
  "EUR",
  "USD",
  "JPY",
  "CZK",
  "DKK",
  "GBP",
  "HUF",
  "PLN",
  "RON",
  "SEK",
  "CHF",
  "ISK",
  "NOK",
  "TRY",
  "AUD",
  "BRL",
  "CAD",
  "CNY",
  "HKD",
  "IDR",
  "ILS",
  "INR",
  "KRW",
  "MXN",
  "MYR",
  "NZD",
  "PHP",
  "SGD",
  "THB",
  "ZAR",
] as const;

/** Units of each currency per 1 EUR, as the ECB publishes them. */
export type Rates = Record<string, number>;

export interface EcbRates {
  date: string;
  rates: Rates;
}

/** Thrown when the body is not the ECB daily rates XML. */
export class RatesShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RatesShapeError";
  }
}

export function parseEcbRates(xml: string): EcbRates {
  const date = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml)?.[1];
  if (date === undefined) throw new RatesShapeError("Unexpected rates response: no date");

  const rates: Rates = {};
  for (const match of xml.matchAll(
    /<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([^'"]*)['"]/g,
  )) {
    const [, currency = "", text = ""] = match;
    const rate = Number(text);
    if (text.trim() === "" || !Number.isFinite(rate) || rate <= 0) {
      throw new RatesShapeError(`Unexpected rates response: rate for ${currency} is "${text}"`);
    }
    rates[currency] = rate;
  }
  if (Object.keys(rates).length === 0) {
    throw new RatesShapeError("Unexpected rates response: no rates");
  }
  return { date, rates };
}

/** One request through `fetchText`. Throws what `fetchText` throws, or `RatesShapeError`. */
export async function fetchRates(fetchText: FetchText): Promise<EcbRates> {
  return parseEcbRates(await fetchText(ECB_RATES_URL));
}

/** `amount` of `currency` in EUR, or null when there is no rate for it. */
export function toEur(amount: number, currency: string, rates: Rates | null): number | null {
  if (currency === "EUR") return amount;
  const rate = rates?.[currency];
  return rate === undefined ? null : amount / rate;
}

/**
 * `amount` of `from` in `to`, through EUR (which counts as 1), or null when a rate is missing.
 * The same currency on both sides needs no rates.
 */
export function convert(
  amount: number,
  from: string,
  to: string,
  rates: Rates | null,
): number | null {
  if (from === to) return amount;
  const eur = toEur(amount, from, rates);
  if (eur === null) return null;
  if (to === "EUR") return eur;
  const rate = rates?.[to];
  return rate === undefined ? null : eur * rate;
}
