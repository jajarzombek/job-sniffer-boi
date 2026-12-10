import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import type { Offer } from "../src/ats/types.ts";
import { loadDiscoveryConfig } from "../src/discovery.ts";
import { loadFilterConfig } from "../src/filter.ts";
import { buildScorePrompt } from "../src/prompts/score.ts";
import { loadRadarConfig } from "../src/radar.ts";
import { loadScoreConfig } from "../src/score.ts";
import { loadResearchConfig } from "../src/sections.ts";
import { loadWatchlist } from "../src/watchlist.ts";

const EXAMPLE = path.join(import.meta.dirname, "..", "config.example");
const file = (name: string) => path.join(EXAMPLE, name);

describe("config.example/", () => {
  test("holds exactly the seven configuration files", () => {
    assert.deepEqual(fs.readdirSync(EXAMPLE).sort(), [
      "discovery.json",
      "filter.json",
      "profile.md",
      "radar.json",
      "research.json",
      "score.json",
      "watchlist.json",
    ]);
  });

  test("radar.json is valid and set to Germany in EUR", () => {
    assert.deepEqual(loadRadarConfig(file("radar.json")), {
      country: { code: "DE", name: "Germany" },
      currency: "EUR",
      salary: { minPerYear: 70000, targetPerYear: 85000 },
    });
  });

  test("filter.json is valid and accepts Germany, EU-wide and EMEA locations", () => {
    const accept = loadFilterConfig(file("filter.json")).location.accept;
    for (const term of ["Germany", "Deutschland", "EU", "EMEA"]) {
      assert.ok(accept.includes(term), term);
    }
    assert.ok(!accept.some((term) => /pol/i.test(term)), accept.join());
  });

  test("score.json is valid with neutral criteria, salary and a travel disqualifier", () => {
    const score = loadScoreConfig(file("score.json"));
    assert.equal(score.limit, 50);
    assert.deepEqual(
      score.criteria.map((c) => [c.key, c.weight]),
      [
        ["stack", 30],
        ["salary", 25],
        ["stability", 20],
        ["remote_culture", 25],
      ],
    );
    assert.deepEqual(
      score.disqualifiers.map((d) => d.key),
      ["travel"],
    );
    assert.doesNotMatch(JSON.stringify(score), /ml_?path|impact|career|ML\/AI/i);
  });

  test("score.json puts travel after the built-in disqualifiers in the prompt", () => {
    const score = loadScoreConfig(file("score.json"));
    const radar = loadRadarConfig(file("radar.json"));
    const offer: Offer = {
      ats: "ashby",
      atsId: "a1",
      title: "Backend Engineer",
      department: null,
      team: null,
      employmentType: null,
      workplaceType: "Remote",
      isRemote: true,
      locations: ["Germany"],
      url: "https://example.com/a1",
      publishedAt: null,
      compensation: null,
      description: null,
    };
    const prompt = buildScorePrompt("p", offer, { radar, score });
    const travel = score.disqualifiers[0];
    assert.ok(travel);
    const line = `- travel: ${travel.description}`;
    assert.ok(prompt.includes(`${line}\n`), prompt);
    assert.ok(prompt.indexOf("- not_remote:") < prompt.indexOf(line));
  });

  test("research.json is valid with one neutral extra section", () => {
    const extras = loadResearchConfig(file("research.json"));
    assert.deepEqual(
      extras.map((section) => [section.key, section.heading]),
      [["on_call", "On-call and incidents"]],
    );
    assert.doesNotMatch(JSON.stringify(extras), /AI|ML|career/);
  });

  test("discovery.json is valid and enables all three sources with limit 200", () => {
    assert.deepEqual(loadDiscoveryConfig(file("discovery.json")), {
      sources: ["workremotely", "europeanremote", "justjoinit"],
      limit: 200,
    });
  });

  test("watchlist.json is valid with one company per ATS", () => {
    assert.deepEqual(
      loadWatchlist(file("watchlist.json")).map((entry) => [entry.name, entry.ats, entry.slug]),
      [
        ["ClickHouse", "ashby", "clickhouse"],
        ["GitLab", "greenhouse", "gitlab"],
        ["Spotify", "lever", "spotify"],
        ["Hugging Face", "workable", "huggingface"],
      ],
    );
  });

  test("profile.md is a fictional, non-empty profile working from Germany", () => {
    const profile = fs.readFileSync(file("profile.md"), "utf8");
    assert.match(profile, /fictional/i);
    assert.match(profile, /Germany/);
    assert.doesNotMatch(profile, /Poland/);
  });
});
