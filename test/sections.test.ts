import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { FIXED_SECTIONS, loadResearchConfig, sectionsFor } from "../src/sections.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const ON_CALL = {
  key: "on_call",
  heading: "On-call and incidents",
  description: "how on-call work is organised and paid",
};
const PRACTICES = {
  key: "engineering_practices",
  heading: "Engineering practices",
  description: "how code review, testing and releases are done",
};

function writeConfig(content: unknown): string {
  const file = path.join(dir, "research.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

/** A list with one entry: `ON_CALL` changed by `change`. */
const withEntry = (change: Record<string, unknown>) => writeConfig([{ ...ON_CALL, ...change }]);

/** Asserts that loading fails with a message naming the file and matching every pattern. */
function rejects(file: string, ...patterns: RegExp[]): void {
  assert.throws(
    () => loadResearchConfig(file),
    (error: Error) => {
      assert.ok(error.message.startsWith(`Invalid research config ${file}: `), error.message);
      for (const pattern of patterns) assert.match(error.message, pattern);
      return true;
    },
  );
}

describe("loadResearchConfig", () => {
  test("reads a valid file in its order", () => {
    assert.deepEqual(loadResearchConfig(writeConfig([ON_CALL, PRACTICES])), [ON_CALL, PRACTICES]);
  });

  test("accepts an empty list", () => {
    assert.deepEqual(loadResearchConfig(writeConfig([])), []);
  });

  test("a missing file names the file", () => {
    rejects(path.join(dir, "research.json"), /cannot read the file/);
  });

  test("rejects invalid JSON", () => {
    rejects(writeConfig("[{"), /not valid JSON/);
  });

  test("rejects a value that is not a list", () => {
    rejects(writeConfig({ sections: [ON_CALL] }), /must be a list of 0 to 6 sections/);
  });

  test("accepts 6 sections and rejects 7", () => {
    const list = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...ON_CALL, key: `extra_${String(i)}` }));
    assert.equal(loadResearchConfig(writeConfig(list(6))).length, 6);
    rejects(writeConfig(list(7)), /must be a list of 0 to 6 sections/);
  });

  test("rejects an entry that is not an object, naming its position", () => {
    rejects(writeConfig([ON_CALL, "on_call"]), /\[1\]: must be an object/);
  });

  test("rejects the key on-call, naming the entry's position", () => {
    rejects(withEntry({ key: "on-call" }), /\[0\]: "key" must be a lower-case letter/);
  });

  test("rejects a key of 41 characters and accepts 40", () => {
    const key = (length: number) => `k${"x".repeat(length - 1)}`;
    assert.equal(loadResearchConfig(withEntry({ key: key(40) }))[0]?.key, key(40));
    rejects(withEntry({ key: key(41) }), /\[0\]: "key"/);
  });

  test("rejects a repeated key, naming it", () => {
    rejects(writeConfig([ON_CALL, PRACTICES, ON_CALL]), /section "on_call": the key is repeated/);
  });

  test("rejects the fixed key hiring_country, naming it as a fixed section", () => {
    rejects(
      withEntry({ key: "hiring_country" }),
      /section "hiring_country": hiring_country is a fixed section/,
    );
  });

  test("rejects every fixed key", () => {
    for (const { key } of FIXED_SECTIONS) rejects(withEntry({ key }), /is a fixed section/);
  });

  test("rejects an unknown and a missing field, naming the entry", () => {
    rejects(withEntry({ weight: 5 }), /section "on_call": "weight" is not a known key/);
    rejects(
      writeConfig([{ key: ON_CALL.key, heading: ON_CALL.heading }]),
      /section "on_call": "description" is missing/,
    );
  });

  for (const [name, heading] of [
    ["an empty", ""],
    ["a blank", "   "],
    ["a two-line", "On-call\nand incidents"],
    ["an 81-character", "x".repeat(81)],
    ["a non-string", 3],
  ] as const) {
    test(`rejects ${name} heading`, () => {
      rejects(
        withEntry({ heading }),
        /section "on_call": "heading" must be one non-empty line of at most 80 characters/,
      );
    });
  }

  test("accepts an 80-character heading", () => {
    assert.equal(loadResearchConfig(withEntry({ heading: "x".repeat(80) }))[0]?.heading.length, 80);
  });

  for (const [name, description] of [
    ["an empty", ""],
    ["a two-line", "on-call\r\npay"],
    ["a 401-character", "x".repeat(401)],
  ] as const) {
    test(`rejects ${name} description`, () => {
      rejects(
        withEntry({ description }),
        /section "on_call": "description" must be one non-empty line of at most 400 characters/,
      );
    });
  }

  test("accepts a 400-character description", () => {
    const description = "x".repeat(400);
    assert.equal(loadResearchConfig(withEntry({ description }))[0]?.description, description);
  });
});

describe("FIXED_SECTIONS", () => {
  test("are the eight fixed sections in prompt order, without AI/ML potential", () => {
    assert.deepEqual(
      FIXED_SECTIONS.map((s) => s.key),
      [
        "product_customers",
        "projects",
        "funding_revenue",
        "layoffs",
        "employee_reviews",
        "remote_culture",
        "hiring_country",
        "downsides",
      ],
    );
  });
});

describe("sectionsFor", () => {
  const SPAIN = { code: "ES", name: "Spain" };

  test("without extras gives the eight fixed sections, hiring naming the country", () => {
    const sections = sectionsFor(SPAIN, []);
    assert.deepEqual(
      sections.map((s) => s.key),
      FIXED_SECTIONS.map((s) => s.key),
    );
    const hiring = sections.find((s) => s.key === "hiring_country");
    assert.equal(hiring?.heading, "Hiring from Spain");
    assert.match(
      hiring.description,
      /^whether someone living in Spain can be hired: staff, entity or office in Spain, /,
    );
    assert.doesNotMatch(JSON.stringify(sections), /<country>|Poland/);
  });

  test("puts two extras in order between hiring_country and downsides", () => {
    const sections = sectionsFor(SPAIN, [ON_CALL, PRACTICES]);
    assert.deepEqual(
      sections.slice(-4).map((s) => s.key),
      ["hiring_country", "on_call", "engineering_practices", "downsides"],
    );
    assert.deepEqual(sections.at(-3), ON_CALL);
    assert.deepEqual(sections.at(-2), PRACTICES);
  });

  test("leaves <country> in an extra section as it is", () => {
    const extra = { ...ON_CALL, heading: "On-call in <country>" };
    assert.equal(sectionsFor(SPAIN, [extra]).at(-2)?.heading, "On-call in <country>");
  });
});
