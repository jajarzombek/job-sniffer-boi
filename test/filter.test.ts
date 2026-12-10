import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  filterOffer,
  levelRule,
  loadFilterConfig,
  locationRule,
  parseCompensation,
  remoteRule,
  salaryRule,
  titleRule,
  type FilterConfig,
} from "../src/filter.ts";
import type { RadarConfig } from "../src/radar.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const validConfig = {
  location: { accept: ["Poland", "EU", "EMEA"], unspecified: ["Remote"] },
  title: { keywords: ["backend", "software engineer"], exclude: ["Ruby", "C++", "Java", ".NET"] },
  level: { accept: ["senior", "staff", "lead"], exclude: ["junior", "manager"] },
};

function writeConfig(content: unknown): string {
  const file = path.join(dir, "filter.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

function withChange(change: (config: typeof validConfig) => void): unknown {
  const copy = structuredClone(validConfig);
  change(copy);
  return copy;
}

function assertInvalid(content: unknown, keyPath: string): void {
  assert.throws(
    () => loadFilterConfig(writeConfig(content)),
    (error: Error) => {
      assert.match(error.message, /filter\.json/);
      assert.ok(error.message.includes(keyPath), `"${error.message}" should name ${keyPath}`);
      return true;
    },
  );
}

describe("loadFilterConfig", () => {
  test("a valid file returns the config", () => {
    assert.deepEqual(loadFilterConfig(writeConfig(validConfig)), validConfig);
  });

  test("a missing file throws an error naming the file", () => {
    const file = path.join(dir, "filter.json");
    assert.throws(
      () => loadFilterConfig(file),
      (error: Error) =>
        error.message.startsWith(`Invalid filter config ${file}: cannot read the file (`),
    );
  });

  test("invalid JSON throws an error naming the file", () => {
    assert.throws(
      () => loadFilterConfig(writeConfig("{ location: ")),
      (error: Error) => {
        assert.match(error.message, /filter\.json/);
        assert.match(error.message, /not valid JSON/);
        return true;
      },
    );
  });

  test("a missing key throws naming the key path", () => {
    assertInvalid(
      withChange((config) => {
        delete (config.level as Partial<typeof config.level>).exclude;
      }),
      "level.exclude",
    );
    assertInvalid(
      withChange((config) => {
        delete (config.title as Partial<typeof config.title>).exclude;
      }),
      "title.exclude",
    );
    assertInvalid(
      withChange((config) => {
        delete (config as Partial<typeof config>).level;
      }),
      "level",
    );
  });

  test("an unknown key throws naming the key path", () => {
    assertInvalid(
      withChange((config) => {
        (config.level as Record<string, unknown>).acept = [];
      }),
      "level.acept",
    );
    assertInvalid({ ...validConfig, extra: 1 }, "extra");
  });

  test("a salary key is invalid: the minimum lives in radar.json", () => {
    assertInvalid(
      { ...validConfig, salary: { minEurPerYear: 70000 } },
      '"salary" is not a known key',
    );
  });

  test("an empty required list throws naming the key path", () => {
    assertInvalid(
      withChange((config) => {
        config.title.keywords = [];
      }),
      "title.keywords",
    );
    assertInvalid(
      withChange((config) => {
        config.location.accept = [];
      }),
      "location.accept",
    );
    assertInvalid(
      withChange((config) => {
        config.level.accept = [];
      }),
      "level.accept",
    );
  });

  test("lists that may be empty are accepted", () => {
    const config = withChange((copy) => {
      copy.location.unspecified = [];
      copy.level.exclude = [];
      copy.title.exclude = [];
    });
    assert.deepEqual(loadFilterConfig(writeConfig(config)), config);
  });

  test("a non-string or empty list item throws naming the item", () => {
    assertInvalid(
      withChange((config) => {
        (config.title.keywords as unknown[]).push(5);
      }),
      "title.keywords[2]",
    );
    assertInvalid(
      withChange((config) => {
        config.location.unspecified = ["  "];
      }),
      "location.unspecified[0]",
    );
  });

  test("a top-level value that is not an object throws", () => {
    assertInvalid([], "must be a JSON object");
  });

  test("the fixture config loads", () => {
    const file = path.join(import.meta.dirname, "fixtures", "filter.json");
    assert.ok(loadFilterConfig(file).location.accept.length > 0);
  });
});

const config: FilterConfig = validConfig;

/** Salary in EUR with a minimum of 70000, as in the spec scenarios. */
const radar: RadarConfig = {
  country: { code: "PL", name: "Poland" },
  currency: "EUR",
  salary: { minPerYear: 70000, targetPerYear: 85000 },
};

/** Salary in SEK with a minimum of 700000. */
const sek: RadarConfig = {
  ...radar,
  currency: "SEK",
  salary: { minPerYear: 700000, targetPerYear: 850000 },
};

describe("titleRule", () => {
  test("a keyword in the title passes", () => {
    assert.equal(titleRule("Senior Software Engineer, Payments", config).outcome, "pass");
    assert.equal(
      titleRule("Staff Platform Engineer, Agentic Engineering", {
        ...config,
        title: { keywords: ["agentic"], exclude: [] },
      }).outcome,
      "pass",
    );
  });

  test("no keyword in the title rejects", () => {
    assert.deepEqual(titleRule("Security Engineer, Platform", config), {
      outcome: "reject",
      detail: "no role keyword in the title",
    });
  });

  test("matching is case-insensitive and ignores repeated whitespace", () => {
    assert.equal(titleRule("BACKEND   Engineer", config).outcome, "pass");
    assert.equal(titleRule("Senior  Software\n Engineer", config).outcome, "pass");
  });

  test("a keyword inside another word does not match", () => {
    assert.equal(titleRule("Backends Engineer", config).outcome, "reject");
  });

  test("an excluded technology rejects and wins over a keyword", () => {
    assert.deepEqual(titleRule("Staff Product Engineer (Ruby on Rails), Backend", config), {
      outcome: "reject",
      detail: 'title matches "Ruby"',
    });
    assert.deepEqual(titleRule("Software Engineer - Cross-platform C++ - Multipass", config), {
      outcome: "reject",
      detail: 'title matches "C++"',
    });
    assert.equal(titleRule("Backend Engineer (.NET)", config).outcome, "reject");
  });

  test("an excluded technology inside another word does not match", () => {
    assert.equal(titleRule("JavaScript Backend Engineer", config).outcome, "pass");
    assert.equal(titleRule("Rubyist Software Engineer", config).outcome, "pass");
  });
});

describe("levelRule", () => {
  test("an excluded term rejects and wins over an accepted one", () => {
    assert.deepEqual(levelRule("Senior Engineering Manager, Backend", config), {
      outcome: "reject",
      detail: 'title matches "manager"',
    });
  });

  test("an accepted term passes", () => {
    assert.equal(levelRule("Staff Frontend Engineer", config).outcome, "pass");
  });

  test("no level term is unknown", () => {
    assert.deepEqual(levelRule("Backend Engineer", config), {
      outcome: "unknown",
      detail: "no level in the title",
    });
  });

  test("lead does not match a substring such as Leading", () => {
    assert.equal(levelRule("Leading Backend Engineer", config).outcome, "unknown");
    assert.equal(levelRule("Lead Backend Engineer", config).outcome, "pass");
  });
});

describe("remoteRule", () => {
  test("OnSite and Hybrid reject, whatever the case", () => {
    assert.equal(remoteRule("OnSite", true).outcome, "reject");
    assert.equal(remoteRule("Hybrid", true).outcome, "reject");
    assert.equal(remoteRule("On-site", null).outcome, "reject");
    assert.equal(remoteRule("hybrid", null).outcome, "reject");
  });

  test("Remote passes", () => {
    assert.equal(remoteRule("Remote", false).outcome, "pass");
  });

  test("without a workplace type, isRemote decides", () => {
    assert.equal(remoteRule("", false).outcome, "reject");
    assert.equal(remoteRule(null, false).outcome, "reject");
    assert.equal(remoteRule("", true).outcome, "pass");
    assert.equal(remoteRule(null, null).outcome, "unknown");
    assert.equal(remoteRule("", null).outcome, "unknown");
  });
});

describe("locationRule", () => {
  test("an accepted term in any location passes", () => {
    assert.equal(locationRule(["Germany", "Remote - EMEA"], config).outcome, "pass");
    assert.equal(locationRule(["Remote (EU)"], config).outcome, "pass");
  });

  test("locations outside the accepted list reject and are all listed", () => {
    const result = locationRule(["Germany", "Bosnia", "Romania"], config);
    assert.equal(result.outcome, "reject");
    assert.equal(result.detail, "Germany, Bosnia, Romania");
  });

  test("only unspecified locations, or none, are unknown", () => {
    assert.equal(locationRule(["Remote"], config).outcome, "unknown");
    assert.equal(locationRule([" remote "], config).outcome, "unknown");
    assert.equal(locationRule([], config).outcome, "unknown");
  });

  test("Remote (US) is not unspecified and rejects", () => {
    assert.equal(locationRule(["Remote (US)"], config).outcome, "reject");
  });

  test("EU does not match inside Seoul", () => {
    assert.equal(locationRule(["Seoul"], config).outcome, "reject");
  });
});

describe("parseCompensation", () => {
  test("the recorded n8n summary reads as EUR 201 600 a year", () => {
    assert.deepEqual(parseCompensation("€127.5K – €201.6K • Offers Equity • Multiple Ranges"), {
      currency: "EUR",
      upper: 201600,
      period: "year",
    });
  });

  test("dollars", () => {
    assert.deepEqual(parseCompensation("$70K – $100K"), {
      currency: "USD",
      upper: 100000,
      period: "year",
    });
  });

  test("prefixed dollar symbols", () => {
    assert.deepEqual(parseCompensation("CA$150K – CA$180K"), {
      currency: "CAD",
      upper: 180000,
      period: "year",
    });
    assert.equal(parseCompensation("A$100K – A$120K")?.currency, "AUD");
    assert.equal(parseCompensation("AU$100K – AU$120K")?.currency, "AUD");
  });

  test("ISO code, thousands separator and a monthly period", () => {
    assert.deepEqual(parseCompensation("PLN 20,000 – 25,000 per month"), {
      currency: "PLN",
      upper: 25000,
      period: "month",
    });
  });

  test("hourly period", () => {
    assert.deepEqual(parseCompensation("€30 – €35 per hour"), {
      currency: "EUR",
      upper: 35,
      period: "hour",
    });
    assert.equal(parseCompensation("£40/hr")?.period, "hour");
    assert.equal(parseCompensation("£5,000/mo")?.period, "month");
  });

  test("M suffix and an open-ended range", () => {
    assert.equal(parseCompensation("€1.2M")?.upper, 1200000);
    assert.equal(parseCompensation("€100K+")?.upper, 100000);
  });

  test("other symbols", () => {
    assert.equal(parseCompensation("£50K – £70K")?.currency, "GBP");
    assert.equal(parseCompensation("80 000 zł")?.currency, "PLN");
    assert.equal(parseCompensation("80 000 zł")?.upper, 80000);
  });

  test("the first segment with a digit is read", () => {
    assert.equal(parseCompensation("Offers Equity • €60K – €75K")?.upper, 75000);
  });

  test("text without a number or a currency returns null", () => {
    assert.equal(parseCompensation("Competitive"), null);
    assert.equal(parseCompensation(null), null);
    assert.equal(parseCompensation("100 – 200"), null);
  });
});

describe("parseCompensation hardening", () => {
  test("a huge summary is unreadable instead of throwing", () => {
    assert.equal(parseCompensation("€" + "1 ".repeat(150000)), null);
  });

  test("an upper bound that is not finite is unreadable", () => {
    assert.equal(parseCompensation("€" + "9".repeat(400)), null);
  });

  test("a dollar sign after a letter is not USD", () => {
    for (const text of ["R$ 5000", "S$100K", "NZ$100K – NZ$120K", "HK$500K", "MX$300K"]) {
      assert.equal(parseCompensation(text), null, text);
    }
    assert.equal(parseCompensation("CA$100K")?.currency, "CAD");
    assert.equal(parseCompensation("$100K")?.currency, "USD");
  });

  test("plain period variants", () => {
    assert.equal(parseCompensation("$40 an hour")?.period, "hour");
    assert.equal(parseCompensation("$40/h")?.period, "hour");
    assert.equal(parseCompensation("$5,000 a month")?.period, "month");
    assert.equal(parseCompensation("$60K/yr")?.period, "year");
  });
});

describe("parseCompensation reads only pay attached to a currency", () => {
  test("every supported range format still reads", () => {
    const cases: [string, string, number, string][] = [
      ["$150K – $200K", "USD", 200000, "year"],
      ["USD 150000 – 200000", "USD", 200000, "year"],
      ["EUR 45 – 50 per hour", "EUR", 50, "hour"],
      ["PLN 20000 – 25000 per month", "PLN", 25000, "month"],
      ["120K – 150K EUR", "EUR", 150000, "year"],
      ["CA$100K – CA$130K", "CAD", 130000, "year"],
      ["zł 20 000 – 25 000", "PLN", 25000, "year"],
      ["€80K", "EUR", 80000, "year"],
      ["$120K to $150K", "USD", 150000, "year"],
      ["EUR 90 000 - 110 000", "EUR", 110000, "year"],
      ["USD 150000.5 – 200000.75", "USD", 200000.75, "year"],
      ["€108.6K – €149.3K", "EUR", 149300, "year"],
    ];
    for (const [text, currency, upper, period] of cases) {
      assert.deepEqual(parseCompensation(text), { currency, upper, period }, text);
    }
  });

  test("numbers not attached to the currency are not pay", () => {
    for (const text of [
      "$ 401(k) match • Offers Equity",
      "Competitive salary + 25 days holiday (EUR)",
      "Salary in USD, paid in 2 installments",
      "USD • 4 weeks PTO",
      "EUR • 5+ years of experience • 10% bonus",
    ]) {
      assert.equal(parseCompensation(text), null, text);
    }
  });

  test("an upper bound of 0 is not a salary", () => {
    assert.equal(parseCompensation("EUR 0 – 0"), null);
  });

  test("only ISO 4217 codes on the ECB list count as a currency", () => {
    assert.equal(parseCompensation("PTO 30"), null);
    assert.equal(parseCompensation("ABC 100000"), null);
    assert.equal(parseCompensation("NOK 900 000 – 1 100 000")?.currency, "NOK");
  });

  test("the first segment with a currency decides; later segments are not read", () => {
    assert.equal(parseCompensation("USD • 4 weeks PTO • $120K – $150K"), null);
    assert.equal(parseCompensation("USD • 4 weeks PTO • $10K stipend"), null);
    assert.deepEqual(parseCompensation("Offers Equity • €60K – €75K"), {
      currency: "EUR",
      upper: 75000,
      period: "year",
    });
  });
});

describe("rule reasons are bounded", () => {
  test("locationRule truncates a long location list in detail", () => {
    const long = "Somewhere ".repeat(500);
    assert.ok(locationRule([long], config).detail.length <= 200);
  });

  test("remoteRule truncates a long workplace type in detail", () => {
    const long = "Onsite ".repeat(500);
    assert.ok(remoteRule(long, null).detail.length <= 200);
  });
});

describe("salaryRule", () => {
  const rates = { USD: 1.25, PLN: 4 };

  test("an upper bound above the minimum passes", () => {
    const result = salaryRule("€127.5K – €201.6K • Offers Equity • Multiple Ranges", radar, rates);
    assert.deepEqual(result, { outcome: "pass", detail: "" });
  });

  test("an upper bound below the minimum rejects, naming the amount and the minimum", () => {
    const result = salaryRule("€50K – €65K", radar, rates);
    assert.equal(result.outcome, "reject");
    assert.equal(result.detail, "65000 EUR/year below 70000");
  });

  test("$70K – $87.5K at 1.25 USD per EUR passes at exactly 70 000", () => {
    assert.equal(salaryRule("$70K – $87.5K", radar, rates).outcome, "pass");
  });

  test("an hourly range is multiplied by 2080 hours", () => {
    const result = salaryRule("€30 – €32 per hour", radar, rates);
    assert.equal(result.outcome, "reject");
    assert.equal(result.detail, "66560 EUR/year below 70000");
  });

  test("a monthly range is multiplied by 12", () => {
    assert.equal(salaryRule("PLN 20,000 – 22,000 per month", radar, rates).outcome, "reject");
    assert.equal(salaryRule("€7K – €8K per month", radar, rates).outcome, "pass");
  });

  test("an unreadable or missing summary is unknown", () => {
    assert.equal(salaryRule("Competitive", radar, rates).outcome, "unknown");
    assert.equal(salaryRule(null, radar, rates).outcome, "unknown");
  });

  test("a currency without a rate is unknown, naming the currency", () => {
    const result = salaryRule("CHF 100K – 120K", radar, rates);
    assert.deepEqual(result, { outcome: "unknown", detail: "no CHF rate" });
  });

  test("without rates a USD range is unknown and a EUR range is still checked", () => {
    assert.equal(salaryRule("$70K – $100K", radar, null).outcome, "unknown");
    assert.equal(salaryRule("€50K – €65K", radar, null).outcome, "reject");
    assert.equal(salaryRule("€90K – €120K", radar, null).outcome, "pass");
  });

  test("in SEK at 11 SEK and 1.25 USD per EUR, $60K – $75K counts as 660000 SEK and rejects", () => {
    const result = salaryRule("$60K – $75K", sek, { SEK: 11, USD: 1.25 });
    assert.deepEqual(result, { outcome: "reject", detail: "660000 SEK/year below 700000" });
  });

  test("in SEK, an offer above the minimum through EUR passes", () => {
    assert.equal(salaryRule("€70K – €80K", sek, { SEK: 11 }).outcome, "pass");
  });

  test("in SEK without rates, a SEK offer is still checked and a EUR offer is unknown", () => {
    assert.deepEqual(salaryRule("SEK 800 000", sek, null), { outcome: "pass", detail: "" });
    assert.equal(salaryRule("SEK 600 000", sek, null).outcome, "reject");
    assert.deepEqual(salaryRule("€90K", sek, null), { outcome: "unknown", detail: "no SEK rate" });
  });
});

describe("filterOffer", () => {
  const rates = { USD: 1.25 };
  const offer = {
    title: "Senior Backend Engineer",
    workplaceType: "Remote",
    isRemote: true,
    locations: ["Poland"],
    compensation: "€90K – €120K" as string | null,
  };

  test("a clean pass has verdict pass and no reasons", () => {
    assert.deepEqual(filterOffer(offer, config, radar, rates), { verdict: "pass", reasons: [] });
  });

  test("missing information passes with unknown reasons for level and salary", () => {
    const result = filterOffer(
      { ...offer, title: "Backend Engineer", compensation: null, locations: ["Europe"] },
      { ...config, location: { ...config.location, accept: ["Europe"] } },
      radar,
      rates,
    );
    assert.equal(result.verdict, "pass");
    assert.deepEqual(
      result.reasons.map(({ rule, outcome }) => [rule, outcome]),
      [
        ["level", "unknown"],
        ["salary", "unknown"],
      ],
    );
  });

  test("a hybrid offer is rejected with a remote reason", () => {
    const result = filterOffer({ ...offer, workplaceType: "Hybrid" }, config, radar, rates);
    assert.equal(result.verdict, "reject");
    assert.deepEqual(result.reasons, [
      { rule: "remote", outcome: "reject", detail: "workplace type Hybrid" },
    ]);
  });

  test("an offer failing two rules has both reasons, in rule order", () => {
    const result = filterOffer(
      { ...offer, title: "Engineering Manager", locations: ["Germany", "Bosnia"] },
      config,
      radar,
      rates,
    );
    assert.equal(result.verdict, "reject");
    assert.deepEqual(
      result.reasons.map(({ rule, outcome }) => [rule, outcome]),
      [
        ["location", "reject"],
        ["title", "reject"],
        ["level", "reject"],
      ],
    );
    assert.equal(result.reasons[0]?.detail, "Germany, Bosnia");
  });

  test("a salary reject alone rejects the offer", () => {
    const result = filterOffer({ ...offer, compensation: "€50K – €65K" }, config, radar, rates);
    assert.equal(result.verdict, "reject");
    assert.deepEqual(result.reasons, [
      { rule: "salary", outcome: "reject", detail: "65000 EUR/year below 70000" },
    ]);
  });

  test("a summary without a real pay range is unknown, not a salary reject", () => {
    const result = filterOffer(
      { ...offer, compensation: "Competitive salary + 25 days holiday (EUR)" },
      config,
      radar,
      rates,
    );
    assert.equal(result.verdict, "pass");
    assert.deepEqual(result.reasons, [
      { rule: "salary", outcome: "unknown", detail: "compensation not readable" },
    ]);
  });

  test("with rates null a USD range is unknown and a EUR range below the minimum rejects", () => {
    const usd = filterOffer({ ...offer, compensation: "$70K – $100K" }, config, radar, null);
    assert.equal(usd.verdict, "pass");
    assert.deepEqual(usd.reasons, [{ rule: "salary", outcome: "unknown", detail: "no USD rate" }]);

    const eur = filterOffer({ ...offer, compensation: "€50K – €65K" }, config, radar, null);
    assert.equal(eur.verdict, "reject");
  });
});
