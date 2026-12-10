import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Offer } from "../src/ats/types.ts";
import type { RadarConfig } from "../src/radar.ts";
import {
  inputHash,
  loadScoreConfig,
  weightedScore,
  type CriterionDef,
  type ScoreConfig,
} from "../src/score.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const validConfig = {
  criteria: [
    { key: "growth", description: "room to grow into a senior role", weight: 25 },
    { key: "stack", description: "fit of the tech stack with the profile", weight: 20 },
    { key: "salary", weight: 20 },
    { key: "stability", description: "company stability and potential", weight: 15 },
    { key: "remote_culture", description: "remote work culture", weight: 10 },
    { key: "product_interest", description: "how much the product interests me", weight: 10 },
  ],
  disqualifiers: [{ key: "travel", description: "travel above 20% of working time" }],
  limit: 30,
};

type Entry = Record<string, unknown>;

function writeConfig(content: unknown): string {
  const file = path.join(dir, "score.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

/** The valid configuration with its criteria replaced. */
const withCriteria = (criteria: unknown[]) => writeConfig({ ...validConfig, criteria });

/** The valid configuration with its disqualifiers replaced. */
const withDisqualifiers = (disqualifiers: unknown[]) =>
  writeConfig({ ...validConfig, disqualifiers });

/** The valid criteria with the one keyed `key` changed. */
const changed = (key: string, change: Entry): Entry[] =>
  validConfig.criteria.map((c) => (c.key === key ? { ...c, ...change } : c));

/** Asserts that loading fails with a message naming the file and matching every pattern. */
function rejects(file: string, ...patterns: RegExp[]): void {
  assert.throws(
    () => loadScoreConfig(file),
    (error: Error) => {
      assert.ok(error.message.startsWith(`Invalid score config ${file}: `), error.message);
      for (const pattern of patterns) assert.match(error.message, pattern);
      return true;
    },
  );
}

/** `count` criteria whose whole weights sum to 100. */
function criteria(count: number): Entry[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `c${String(index)}`,
    description: `criterion ${String(index)}`,
    weight: Math.floor(100 / count) + (index < 100 % count ? 1 : 0),
  }));
}

describe("loadScoreConfig", () => {
  test("reads a valid file, salary with a null description", () => {
    assert.deepEqual(loadScoreConfig(writeConfig(validConfig)), {
      criteria: validConfig.criteria.map((c) => ({ description: null, ...c })),
      disqualifiers: validConfig.disqualifiers,
      limit: 30,
    });
  });

  test("keeps the order of the file", () => {
    const reversed = [...validConfig.criteria].reverse();
    assert.deepEqual(
      loadScoreConfig(withCriteria(reversed)).criteria.map((c) => c.key),
      reversed.map((c) => c.key),
    );
  });

  test("the fixture file is valid", () => {
    const file = path.join(import.meta.dirname, "fixtures", "score.json");
    assert.equal(loadScoreConfig(file).limit, 30);
  });

  test("a missing file names the file", () => {
    const file = path.join(dir, "score.json");
    assert.throws(
      () => loadScoreConfig(file),
      (error: Error) => error.message.includes(file),
    );
  });

  test("invalid JSON names the file", () => {
    rejects(writeConfig("{"), /not valid JSON/);
  });

  test("a non-object is rejected", () => {
    rejects(writeConfig([]), /must be a JSON object/);
  });

  test("weights summing to 90 are rejected", () => {
    rejects(withCriteria(changed("growth", { weight: 15 })), /the weights must sum to 100, not 90/);
  });

  for (const weight of [-1, 1.5, "20", null]) {
    test(`weight ${JSON.stringify(weight)} is rejected`, () => {
      rejects(
        withCriteria(changed("stack", { weight })),
        /criterion "stack": "weight" must be a whole number from 0/,
      );
    });
  }

  test("a weight of 0 is accepted", () => {
    const file = withCriteria([
      ...changed("growth", { weight: 45 }).filter((c) => c.key !== "stack"),
      { key: "stack", description: "stack", weight: 0 },
    ]);
    assert.equal(loadScoreConfig(file).criteria.at(-1)?.weight, 0);
  });

  test("an unknown field threshold of the criterion stack is named", () => {
    rejects(
      withCriteria(changed("stack", { threshold: 3 })),
      /criterion "stack": "threshold" is not a known key/,
    );
  });

  test("a missing weight or description is named", () => {
    const noWeight = validConfig.criteria.map((c) =>
      c.key === "stack" ? { key: c.key, description: "d" } : c,
    );
    rejects(withCriteria(noWeight), /criterion "stack": "weight" is missing/);
    const noDescription = validConfig.criteria.map((c) =>
      c.key === "stack" ? { key: c.key, weight: c.weight } : c,
    );
    rejects(withCriteria(noDescription), /criterion "stack": "description" is missing/);
  });

  test("a repeated criterion stack is named", () => {
    const repeated = [
      ...changed("stack", { weight: 10 }),
      { key: "stack", description: "again", weight: 10 },
    ];
    rejects(withCriteria(repeated), /criterion "stack": the key is repeated/);
  });

  test("a description on salary is rejected: salary is built in", () => {
    rejects(
      withCriteria(changed("salary", { description: "pay" })),
      /criterion "salary": salary is built in and takes no description/,
    );
  });

  test("a disqualifier named not_remote is rejected: it is built in", () => {
    for (const key of ["intermediary", "not_eligible", "not_remote"]) {
      rejects(
        withDisqualifiers([{ key, description: "my own" }]),
        new RegExp(`disqualifier "${key}": ${key} is built in`),
      );
    }
  });

  test("a weights object is not a known key and criteria is missing", () => {
    const file = writeConfig({ weights: { stack: 100 }, disqualifiers: [], limit: 30 });
    rejects(file, /"weights" is not a known key/, /"criteria" is missing/);
  });

  test("0 criteria are rejected", () => {
    rejects(withCriteria([]), /"criteria" must be a list of 1 to 12 criteria/);
  });

  test("13 criteria are rejected and 12 accepted", () => {
    rejects(withCriteria(criteria(13)), /"criteria" must be a list of 1 to 12 criteria/);
    assert.equal(loadScoreConfig(withCriteria(criteria(12))).criteria.length, 12);
  });

  test("criteria that are not a list are rejected", () => {
    rejects(writeConfig({ ...validConfig, criteria: {} }), /"criteria" must be a list/);
  });

  test("11 disqualifiers are rejected, 10 and 0 accepted", () => {
    const list = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        key: `d${String(index)}`,
        description: "x",
      }));
    rejects(withDisqualifiers(list(11)), /"disqualifiers" must be a list of 0 to 10 disqualifiers/);
    assert.equal(loadScoreConfig(withDisqualifiers(list(10))).disqualifiers.length, 10);
    assert.deepEqual(loadScoreConfig(withDisqualifiers([])).disqualifiers, []);
  });

  test("a repeated disqualifier is named", () => {
    const twice = [
      { key: "travel", description: "a" },
      { key: "travel", description: "b" },
    ];
    rejects(withDisqualifiers(twice), /disqualifier "travel": the key is repeated/);
  });

  test("an unknown field or a weight on a disqualifier is named", () => {
    rejects(
      withDisqualifiers([{ key: "travel", description: "a", weight: 5 }]),
      /disqualifier "travel": "weight" is not a known key/,
    );
    rejects(
      withDisqualifiers([{ key: "travel" }]),
      /disqualifier "travel": "description" is missing/,
    );
  });

  for (const key of ["ML-Path", "1stack", "_stack", "", "a".repeat(41), 7]) {
    test(`criterion key ${JSON.stringify(key)} is rejected`, () => {
      rejects(
        withCriteria(changed("stack", { key })),
        /criteria\[1\]: "key" must be a lower-case letter followed by up to 39 lower-case letters, digits or underscores/,
      );
    });
  }

  test("a disqualifier key ML-Path is rejected", () => {
    rejects(
      withDisqualifiers([{ key: "ML-Path", description: "x" }]),
      /disqualifiers\[0\]: "key" must be a lower-case letter/,
    );
  });

  test("a key of 40 characters is accepted", () => {
    const key = `a${"b".repeat(39)}`;
    assert.equal(loadScoreConfig(withCriteria(changed("stack", { key }))).criteria[1]?.key, key);
  });

  for (const [name, description] of [
    ["two-line", "fit of the stack\nwith the profile"],
    ["carriage-return", "fit\rof the stack"],
    ["empty", ""],
    ["blank", "   "],
    ["301-character", "x".repeat(301)],
    ["non-string", 5],
  ] as const) {
    test(`a ${name} criterion description is rejected`, () => {
      rejects(
        withCriteria(changed("stack", { description })),
        /criterion "stack": "description" must be one non-empty line of at most 300 characters/,
      );
    });
  }

  test("a two-line disqualifier description is rejected", () => {
    rejects(
      withDisqualifiers([{ key: "travel", description: "a\nb" }]),
      /disqualifier "travel": "description" must be one non-empty line of at most 300 characters/,
    );
  });

  test("a description of 300 characters is accepted", () => {
    const description = "x".repeat(300);
    const file = withCriteria(changed("stack", { description }));
    assert.equal(loadScoreConfig(file).criteria[1]?.description, description);
  });

  test("an entry that is not an object is rejected", () => {
    rejects(withCriteria([...validConfig.criteria, "stack"]), /criteria\[6\]: must be an object/);
    rejects(withDisqualifiers([null]), /disqualifiers\[0\]: must be an object/);
  });

  for (const limit of [-1, 1.5, "30"]) {
    test(`limit ${JSON.stringify(limit)} is rejected`, () => {
      rejects(writeConfig({ ...validConfig, limit }), /"limit" must be a whole number from 0/);
    });
  }

  test("limit 0 is accepted", () => {
    assert.equal(loadScoreConfig(writeConfig({ ...validConfig, limit: 0 })).limit, 0);
  });

  test("a salary key is invalid: the threshold and target live in radar.json", () => {
    const salary = { thresholdEurPerYear: 70000, targetEurPerYear: 85000 };
    rejects(writeConfig({ ...validConfig, salary }), /"salary" is not a known key/);
  });

  test("an unknown top-level key is named", () => {
    rejects(writeConfig({ ...validConfig, extra: 1 }), /"extra" is not a known key/);
  });
});

describe("weightedScore", () => {
  const defs: CriterionDef[] = [
    { key: "growth", description: "g", weight: 25 },
    { key: "stack", description: "s", weight: 20 },
    { key: "salary", description: null, weight: 20 },
    { key: "stability", description: "st", weight: 15 },
    { key: "remote_culture", description: "r", weight: 10 },
    { key: "product_interest", description: "p", weight: 10 },
  ];
  const ratings = {
    growth: 5,
    stack: 4,
    salary: 3,
    stability: 4,
    remote_culture: 5,
    product_interest: 2,
  };

  test("ratings 5,4,3,4,5,2 with weights 25/20/20/15/10/10 give 79", () => {
    assert.equal(weightedScore(ratings, defs), 79);
  });

  test("all ones give 20 and all fives give 100", () => {
    const all = (rating: number) => Object.fromEntries(defs.map((c) => [c.key, rating]));
    assert.equal(weightedScore(all(1), defs), 20);
    assert.equal(weightedScore(all(5), defs), 100);
  });

  test("a missing rating for a configured criterion gives null", () => {
    const missing = Object.fromEntries(Object.entries(ratings).filter(([k]) => k !== "stability"));
    assert.equal(weightedScore(missing, defs), null);
  });

  test("a configured criterion named constructor without a stored rating gives null", () => {
    const withConstructor = [...defs, { key: "constructor", description: "c", weight: 5 }];
    assert.equal(weightedScore(ratings, withConstructor), null);
  });

  test("a rating for a criterion no longer configured is ignored", () => {
    assert.equal(weightedScore({ ...ratings, vibes: 1 }, defs), 79);
  });
});

describe("inputHash", () => {
  const offer: Offer = {
    ats: "ashby",
    atsId: "a1",
    title: "Backend Engineer",
    department: null,
    team: null,
    employmentType: null,
    workplaceType: "Remote",
    isRemote: true,
    locations: ["Poland"],
    url: "https://example.com/a1",
    publishedAt: null,
    compensation: null,
    description: "Build things.",
  };

  const radar: RadarConfig = {
    country: { code: "PL", name: "Poland" },
    currency: "EUR",
    salary: { minPerYear: 70000, targetPerYear: 85000 },
  };
  const scoring: ScoreConfig = {
    ...validConfig,
    criteria: validConfig.criteria.map((c) => ({ description: null, ...c })),
  };
  const hash = (
    changed: Partial<Offer> = {},
    profile = "profile",
    config = radar,
    score: ScoreConfig = scoring,
  ) => inputHash({ ...offer, ...changed }, profile, config, score);
  /** The hash with the score configuration changed by `change`. */
  const hashWith = (change: Partial<ScoreConfig>) =>
    hash({}, "profile", radar, { ...scoring, ...change });
  const criterion = (key: string, change: Partial<CriterionDef>) =>
    scoring.criteria.map((c) => (c.key === key ? { ...c, ...change } : c));

  test("is stable for the same input", () => {
    assert.equal(hash(), hash());
  });

  const changes: [string, Partial<Offer>][] = [
    ["title", { title: "Frontend Engineer" }],
    ["locations", { locations: ["Germany"] }],
    ["compensation", { compensation: "€100K" }],
    ["description", { description: "Build other things." }],
    ["workplace type", { workplaceType: "Hybrid" }],
    ["employment type", { employmentType: "Contract" }],
  ];
  for (const [name, changed] of changes) {
    test(`a changed ${name} changes the hash`, () => {
      assert.notEqual(hash(changed), hash());
    });
  }

  test("a changed profile changes the hash", () => {
    assert.notEqual(hash({}, "profile, edited"), hash());
  });

  test("a changed salary minimum or target changes the hash", () => {
    const { salary } = radar;
    assert.notEqual(
      hash({}, "profile", { ...radar, salary: { ...salary, minPerYear: 60000 } }),
      hash(),
    );
    assert.notEqual(
      hash({}, "profile", { ...radar, salary: { ...salary, targetPerYear: 100000 } }),
      hash(),
    );
  });

  test("a changed country or currency changes the hash", () => {
    assert.notEqual(
      hash({}, "profile", { ...radar, country: { code: "ES", name: "Poland" } }),
      hash(),
    );
    assert.notEqual(hash({}, "profile", { ...radar, currency: "SEK" }), hash());
  });

  test("an added criterion changes the hash", () => {
    const criteria = [
      ...criterion("growth", { weight: 15 }),
      { key: "learning", description: "what the candidate would learn", weight: 10 },
    ];
    assert.notEqual(hashWith({ criteria }), hash());
  });

  test("a removed criterion changes the hash", () => {
    const criteria = criterion("growth", { weight: 35 }).filter(
      (c) => c.key !== "product_interest",
    );
    assert.notEqual(hashWith({ criteria }), hash());
  });

  test("a changed criterion description changes the hash", () => {
    assert.notEqual(hashWith({ criteria: criterion("stack", { description: "Go only" }) }), hash());
  });

  test("a renamed criterion changes the hash", () => {
    assert.notEqual(hashWith({ criteria: criterion("stack", { key: "tech" }) }), hash());
  });

  test("reordered criteria change the hash", () => {
    assert.notEqual(hashWith({ criteria: [...scoring.criteria].reverse() }), hash());
  });

  test("a changed, added or removed disqualifier changes the hash", () => {
    const [travel] = scoring.disqualifiers;
    assert.ok(travel);
    const changedTravel = [{ ...travel, description: "travel above 10% of working time" }];
    assert.notEqual(hashWith({ disqualifiers: changedTravel }), hash());
    const added = [...scoring.disqualifiers, { key: "on_call", description: "on-call duty" }];
    assert.notEqual(hashWith({ disqualifiers: added }), hash());
    assert.notEqual(hashWith({ disqualifiers: [] }), hash());
  });

  test("changed weights or limit alone do not change the hash", () => {
    const criteria = criterion("growth", { weight: 5 }).map((c) =>
      c.key === "stack" ? { ...c, weight: 40 } : c,
    );
    assert.equal(hashWith({ criteria }), hash());
    assert.equal(hashWith({ limit: 0 }), hash());
  });

  test("fields the prompt does not show do not change the hash", () => {
    assert.equal(
      hash({ url: "https://example.com/other", publishedAt: "2026-01-01", team: "X" }),
      hash(),
    );
  });
});
