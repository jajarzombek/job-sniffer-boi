import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isControl, printable } from "../src/printable.ts";

describe("printable", () => {
  test("replaces C0 and C1 controls, DEL and newlines with a space", () => {
    assert.equal(printable("a\u001b[31mb\u0007c\u009bd\u007fe\nf\rg\th"), "a [31mb c d e f g h");
  });

  test("replaces bidi overrides and isolates with a space", () => {
    const bidi = ["‪", "‫", "‬", "‭", "‮", "⁦", "⁧", "⁨", "⁩"];
    assert.equal(printable(`x${bidi.join("")}y`), `x${" ".repeat(bidi.length)}y`);
  });

  test("keeps ordinary text, accents and non-Latin letters", () => {
    assert.equal(printable("Łódź Labs – Яндекс 東京 €5K"), "Łódź Labs – Яндекс 東京 €5K");
  });

  test("isControl matches exactly the replaced characters", () => {
    assert.equal(isControl("\u001b"), true);
    assert.equal(isControl("⁩"), true);
    assert.equal(isControl("⁰"), false);
    assert.equal(isControl("a"), false);
  });
});
