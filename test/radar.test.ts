import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { loadRadarConfig } from "../src/radar.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const validConfig = {
  country: { code: "ES", name: "Spain" },
  currency: "EUR",
  salary: { minPerYear: 70000, targetPerYear: 85000 },
};

function writeConfig(content: unknown): string {
  const file = path.join(dir, "radar.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

/** Asserts that loading `content` throws one error naming the file and matching `reason`. */
function assertInvalid(content: unknown, reason: RegExp): void {
  const file = writeConfig(content);
  assert.throws(
    () => loadRadarConfig(file),
    (error: Error) => {
      assert.ok(error.message.startsWith(`Invalid radar config ${file}: `), error.message);
      assert.match(error.message, reason);
      return true;
    },
  );
}

describe("loadRadarConfig", () => {
  test("reads a valid file", () => {
    assert.deepEqual(loadRadarConfig(writeConfig(validConfig)), validConfig);
  });

  test("accepts a currency on the ECB list and a target equal to the minimum", () => {
    const config = {
      ...validConfig,
      currency: "SEK",
      salary: { minPerYear: 700000, targetPerYear: 700000 },
    };
    assert.deepEqual(loadRadarConfig(writeConfig(config)), config);
  });

  test("a missing file names the file", () => {
    const file = path.join(dir, "radar.json");
    assert.throws(
      () => loadRadarConfig(file),
      (error: Error) =>
        error.message.startsWith(`Invalid radar config ${file}: `) &&
        error.message.includes("no such file"),
    );
  });

  test("invalid JSON names the file", () => {
    assertInvalid("{", /not valid JSON/);
  });

  test("a value that is not an object is invalid", () => {
    assertInvalid([], /must be a JSON object/);
  });

  test("a missing key is named", () => {
    const withoutCurrency: Partial<typeof validConfig> = structuredClone(validConfig);
    delete withoutCurrency.currency;
    assertInvalid(withoutCurrency, /"currency" is missing/);
    assertInvalid({ ...validConfig, country: { code: "ES" } }, /"country\.name" is missing/);
    assertInvalid(
      { ...validConfig, salary: { minPerYear: 70000 } },
      /"salary\.targetPerYear" is missing/,
    );
  });

  test("an unknown key is named", () => {
    assertInvalid({ ...validConfig, extra: 1 }, /"extra" is not a known key/);
    assertInvalid(
      { ...validConfig, country: { ...validConfig.country, region: "EU" } },
      /"country\.region" is not a known key/,
    );
    assertInvalid(
      { ...validConfig, salary: { ...validConfig.salary, minEurPerYear: 1 } },
      /"salary\.minEurPerYear" is not a known key/,
    );
  });

  test("country and salary must be objects", () => {
    assertInvalid({ ...validConfig, country: "ES" }, /"country" must be an object/);
    assertInvalid({ ...validConfig, salary: 70000 }, /"salary" must be an object/);
  });

  for (const code of ["es", "ESP", "E", "", 34]) {
    test(`country code ${JSON.stringify(code)} must be two capital letters`, () => {
      assertInvalid(
        { ...validConfig, country: { ...validConfig.country, code } },
        /"country\.code" must be two capital letters/,
      );
    });
  }

  for (const name of ["", "   ", 1]) {
    test(`country name ${JSON.stringify(name)} must be a non-empty string`, () => {
      assertInvalid(
        { ...validConfig, country: { ...validConfig.country, name } },
        /"country\.name" must be a non-empty string/,
      );
    });
  }

  for (const currency of ["ARS", "eur", "", 978]) {
    test(`currency ${JSON.stringify(currency)} must be EUR or on the ECB list`, () => {
      assertInvalid(
        { ...validConfig, currency },
        /"currency" must be EUR or on the ECB reference list/,
      );
    });
  }

  for (const minPerYear of [0, -1, "70000", Number.POSITIVE_INFINITY]) {
    test(`minimum ${String(minPerYear)} must be a positive number`, () => {
      // Infinity is not JSON; it is written as a number too large to be finite.
      const content =
        minPerYear === Number.POSITIVE_INFINITY
          ? JSON.stringify(validConfig).replace("70000", "1e999")
          : { ...validConfig, salary: { ...validConfig.salary, minPerYear } };
      assertInvalid(content, /"salary\.minPerYear" must be a positive number/);
    });
  }

  test("a non-positive target is named", () => {
    assertInvalid(
      { ...validConfig, salary: { minPerYear: 70000, targetPerYear: 0 } },
      /"salary\.targetPerYear" must be a positive number/,
    );
  });

  test("a target below the minimum is named", () => {
    assertInvalid(
      { ...validConfig, salary: { minPerYear: 80000, targetPerYear: 70000 } },
      /"salary\.targetPerYear" must not be below the minimum/,
    );
  });
});
