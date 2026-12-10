import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import {
  convert,
  CURRENCY_CODES,
  ECB_RATES_URL,
  fetchRates,
  parseEcbRates,
  RatesShapeError,
  toEur,
} from "../src/fx.ts";

const FIXTURE = fs.readFileSync(
  new URL("fixtures/ecb/eurofxref-daily.xml", import.meta.url),
  "utf8",
);

describe("parseEcbRates", () => {
  test("reads the date and the rates of the recorded file", () => {
    const { date, rates } = parseEcbRates(FIXTURE);

    assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
    for (const currency of ["USD", "GBP", "PLN"]) {
      const rate = rates[currency];
      assert.ok(rate !== undefined && rate > 0, currency);
    }
  });

  test("reads each rate as units of the currency per EUR", () => {
    const xml = `<Cube><Cube time='2026-05-12'><Cube currency='USD' rate='1.25'/></Cube></Cube>`;

    assert.deepEqual(parseEcbRates(xml), { date: "2026-05-12", rates: { USD: 1.25 } });
  });

  test("throws RatesShapeError for a body without rates", () => {
    assert.throws(() => parseEcbRates("<html>Service unavailable</html>"), RatesShapeError);
    assert.throws(() => parseEcbRates("<Cube time='2026-05-12'></Cube>"), RatesShapeError);
  });

  test("throws RatesShapeError for a body without a date", () => {
    assert.throws(() => parseEcbRates("<Cube currency='USD' rate='1.25'/>"), RatesShapeError);
  });

  test("throws RatesShapeError for a rate that is not a positive number", () => {
    for (const rate of ["abc", "0", "-1.2", ""]) {
      const xml = `<Cube time='2026-05-12'><Cube currency='USD' rate='${rate}'/></Cube>`;
      assert.throws(() => parseEcbRates(xml), RatesShapeError, rate);
    }
  });
});

describe("toEur", () => {
  const rates = { USD: 1.25, PLN: 4 };

  test("EUR stays as it is, with or without rates", () => {
    assert.equal(toEur(100, "EUR", rates), 100);
    assert.equal(toEur(100, "EUR", null), 100);
  });

  test("divides by the rate", () => {
    assert.equal(toEur(100_000, "USD", rates), 80_000);
    assert.equal(toEur(20_000, "PLN", rates), 5_000);
  });

  test("a currency without a rate, or no rates at all, gives null", () => {
    assert.equal(toEur(100, "XYZ", rates), null);
    assert.equal(toEur(100, "USD", null), null);
  });
});

describe("convert", () => {
  const rates = { USD: 1.25, SEK: 11 };

  test("the same currency stays as it is and needs no rates", () => {
    assert.equal(convert(60_000, "SEK", "SEK", null), 60_000);
    assert.equal(convert(60_000, "XYZ", "XYZ", {}), 60_000);
  });

  test("goes through EUR: 60000 USD at 1.25 USD and 11 SEK per EUR is 528000 SEK", () => {
    assert.equal(convert(60_000, "USD", "SEK", rates), 528_000);
  });

  test("EUR counts as 1 on either side", () => {
    assert.equal(convert(60_000, "USD", "EUR", rates), 48_000);
    assert.equal(convert(1_000, "EUR", "SEK", rates), 11_000);
  });

  test("a missing rate on either side, or no rates at all, gives null", () => {
    assert.equal(convert(100, "XYZ", "SEK", rates), null);
    assert.equal(convert(100, "USD", "XYZ", rates), null);
    assert.equal(convert(100, "USD", "SEK", null), null);
    assert.equal(convert(100, "EUR", "SEK", null), null);
  });
});

describe("CURRENCY_CODES", () => {
  test("holds EUR and every currency of the recorded ECB file, and nothing else", () => {
    const recorded = Object.keys(parseEcbRates(FIXTURE).rates);

    assert.deepEqual([...CURRENCY_CODES].sort(), ["EUR", ...recorded].sort());
  });
});

describe("fetchRates", () => {
  test("sends exactly one request, to ECB_RATES_URL, and parses the answer", async () => {
    const requests: string[] = [];
    const fetchText = (url: string): Promise<string> => {
      requests.push(url);
      return Promise.resolve(FIXTURE);
    };

    const result = await fetchRates(fetchText);

    assert.deepEqual(requests, [ECB_RATES_URL]);
    assert.deepEqual(result, parseEcbRates(FIXTURE));
  });

  test("lets a failed request and a broken body through as errors", async () => {
    await assert.rejects(
      fetchRates(() => Promise.reject(new Error("HTTP 503"))),
      /HTTP 503/,
    );
    await assert.rejects(
      fetchRates(() => Promise.resolve("<html/>")),
      RatesShapeError,
    );
  });
});
