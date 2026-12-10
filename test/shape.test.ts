import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { amountRange, uniqueNames } from "../src/ats/shape.ts";

describe("uniqueNames", () => {
  test("trims, drops empty and non-strings, dedupes any case, keeps first spelling and order", () => {
    assert.deepEqual(
      uniqueNames([" Remote, EMEA ", "", "  ", 3, null, "remote, emea", "Berlin", "BERLIN"]),
      ["Remote, EMEA", "Berlin"],
    );
  });
});

describe("amountRange", () => {
  test("both, one or neither amount", () => {
    assert.equal(amountRange(1000, 2000), "1000 – 2000");
    assert.equal(amountRange(1000, null), "1000");
    assert.equal(amountRange(null, 2000), "2000");
    assert.equal(amountRange(null, null), null);
  });
});
