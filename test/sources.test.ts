import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { loadRadarConfig } from "../src/radar.ts";
import { europeanRemote } from "../src/sources/europeanremote.ts";
import { justJoinIt } from "../src/sources/justjoinit.ts";
import { SourceShapeError } from "../src/sources/types.ts";
import { workRemotely } from "../src/sources/workremotely.ts";

const sourcesDir = path.join(import.meta.dirname, "fixtures", "sources");
const SPAIN = { code: "ES", name: "Spain" };
const PL = { code: "PL", name: "Poland" };
/** The fixture country, which the recorded WorkRemotely.eu list is filtered to. */
const FIXTURE_COUNTRY = loadRadarConfig(
  path.join(import.meta.dirname, "fixtures", "radar.json"),
).country;

function fixture(source: string, file: string): string {
  return fs.readFileSync(path.join(sourcesDir, source, file), "utf8");
}

describe("recorded source fixtures", () => {
  const files = fs
    .readdirSync(sourcesDir)
    .flatMap((source) =>
      fs.readdirSync(path.join(sourcesDir, source)).map((file) => `${source}/${file}`),
    )
    .sort();

  test("each source has one recorded body and one broken variant", () => {
    assert.deepEqual(files, [
      "europeanremote/broken.md",
      "europeanremote/readme.md",
      "justjoinit/broken.html",
      "justjoinit/remote.html",
      "workremotely/broken.json",
      "workremotely/jobs.json",
    ]);
  });

  test("fixtures contain no email addresses or tracking parameters", () => {
    for (const file of [...files.map((name) => path.join(sourcesDir, name))]) {
      const text = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, file);
      assert.doesNotMatch(text, /utm_|fbclid|gclid/, file);
    }
  });
});

describe("EuropeanRemote", () => {
  test("reads the raw README on GitHub", () => {
    assert.equal(
      europeanRemote.url,
      "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
    );
    assert.equal(europeanRemote.name, "europeanremote");
  });

  test("the recorded README yields each company with its https team page", () => {
    assert.deepEqual(europeanRemote.parse(fixture("europeanremote", "readme.md"), SPAIN), [
      { name: "1Password", link: "https://europeanremote.com/teams/1password" },
      { name: "Epam", link: "https://europeanremote.com/teams/epam" },
      { name: "GitLab", link: "https://europeanremote.com/teams/gitlab" },
    ]);
  });

  test("the broken variant yields no company", () => {
    assert.deepEqual(europeanRemote.parse(fixture("europeanremote", "broken.md"), SPAIN), []);
  });

  test("the country does not change the companies", () => {
    const body = fixture("europeanremote", "readme.md");
    assert.deepEqual(europeanRemote.parse(body, SPAIN), europeanRemote.parse(body, PL));
  });

  test("a link that is not https becomes null", () => {
    const body = [
      "| [Acme](http://acme.example/team) | Poland |",
      "| [Globex](javascript:alert%281%29) | Poland |",
      "| [Initech](/teams/initech) | Poland |",
    ].join("\n");

    assert.deepEqual(europeanRemote.parse(body, SPAIN), [
      { name: "Acme", link: null },
      { name: "Globex", link: null },
      { name: "Initech", link: null },
    ]);
  });

  test("names with no letter or digit or over 100 characters are dropped", () => {
    const body = [
      "| [--- ...](https://europeanremote.com/teams/a) | X |",
      `| [${"A".repeat(101)}](https://europeanremote.com/teams/b) | X |`,
      `| [${"B".repeat(100)}](https://europeanremote.com/teams/c) | X |`,
      "| [Łódź Labs](https://europeanremote.com/teams/d) | X |",
    ].join("\n");

    assert.deepEqual(
      europeanRemote.parse(body, SPAIN).map((company) => company.name),
      ["B".repeat(100), "Łódź Labs"],
    );
  });

  test("control characters are removed from a name and the name is trimmed", () => {
    const body = "| [ \u001b[31mAc\u0007me‮ ](https://europeanremote.com/teams/acme) | X |";

    assert.deepEqual(europeanRemote.parse(body, SPAIN), [
      { name: "[31mAcme", link: "https://europeanremote.com/teams/acme" },
    ]);
  });

  test("a name listed twice is returned once, with its first link", () => {
    const body = [
      "| [Acme](https://europeanremote.com/teams/acme) | X |",
      "| [Acme](https://europeanremote.com/teams/acme-2) | X |",
    ].join("\n");

    assert.deepEqual(europeanRemote.parse(body, SPAIN), [
      { name: "Acme", link: "https://europeanremote.com/teams/acme" },
    ]);
  });
});

describe("WorkRemotely.eu", () => {
  test("reads the JSON list of every job the site shows", () => {
    assert.equal(workRemotely.url, "https://workremotely.eu/api/jobs");
    assert.equal(workRemotely.name, "workremotely");
  });

  test("the recorded list yields the company of each job open to the fixture country, linked to the job", () => {
    assert.deepEqual(workRemotely.parse(fixture("workremotely", "jobs.json"), FIXTURE_COUNTRY), [
      { name: "Horizon3", link: "https://workremotely.eu/go/ashby%3Ahorizon3ai%3A5230b789" },
      { name: "XTB", link: "https://workremotely.eu/go/greenhouse%3Axtb%3Afdc49352" },
      { name: "Newxel", link: "https://workremotely.eu/go/ashby%3Anewxel%3A98c8f238" },
      { name: "Supabase", link: "https://workremotely.eu/go/ashby%3Asupabase%3Afixture" },
    ]);
  });

  /** A list body with one job per entry; only the fields the parser reads. */
  function list(...jobs: Record<string, unknown>[]): string {
    return JSON.stringify({ jobs, count: jobs.length, updated_at: "2026-12-09T06:00:00+00:00" });
  }

  test("a job is open to a country when the country is eligible or it is EU-wide, EMEA or worldwide", () => {
    const body = list(
      { id: "a:1", company: "Eligible", eu_status: "some", eligible: ["DE", "PL"] },
      { id: "a:2", company: "EuWide", eu_status: "eu_wide", eligible: [] },
      { id: "a:3", company: "Emea", eu_status: "emea", eligible: [] },
      { id: "a:4", company: "World", eu_status: "worldwide", eligible: [] },
      { id: "a:5", company: "Elsewhere", eu_status: "some", eligible: ["DE"] },
      { id: "a:6", company: "Unknown", eu_status: "unknown", eligible: [] },
      { id: "a:7", company: "NoFields" },
    );
    assert.deepEqual(
      workRemotely.parse(body, PL).map((c) => c.name),
      ["Eligible", "EuWide", "Emea", "World"],
    );
  });

  test("a job eligible only in other countries is left out for ES; ES and EU-wide jobs are kept", () => {
    const body = list(
      { id: "a:1", company: "Acme", eu_status: "some", eligible: ["DE", "PL"] },
      { id: "a:2", company: "Globex", eu_status: "some", eligible: ["ES"] },
      { id: "a:3", company: "Initech", eu_status: "eu_wide", eligible: [] },
    );
    assert.deepEqual(
      workRemotely.parse(body, SPAIN).map((c) => c.name),
      ["Globex", "Initech"],
    );
  });

  test("a job without an id has no link", () => {
    assert.deepEqual(workRemotely.parse(list({ company: "Acme", eu_status: "worldwide" }), PL), [
      { name: "Acme", link: null },
    ]);
  });

  test("names with no letter or digit, or over 100 characters, are dropped", () => {
    const job = (company: string) => ({ id: "a:1", company, eligible: ["PL"] });
    assert.deepEqual(
      workRemotely.parse(list(job("& -"), job("A".repeat(101)), job("XTB")), PL).map((c) => c.name),
      ["XTB"],
    );
  });

  test("a body without a jobs list is a shape error", () => {
    assert.throws(
      () => workRemotely.parse(fixture("workremotely", "broken.json"), PL),
      (error: Error) => error instanceof SourceShapeError && error.message.includes("jobs"),
    );
    assert.throws(() => workRemotely.parse("<!doctype html><p>Busy</p>", PL), SourceShapeError);
  });

  test("a job whose company is not a string is a shape error", () => {
    assert.throws(
      () => workRemotely.parse(list({ id: "a:1", company: 7, eligible: ["PL"] }), PL),
      (error: Error) =>
        error instanceof SourceShapeError && error.message.includes("jobs[0].company"),
    );
  });
});

describe("Just Join IT", () => {
  test("reads the remote offers page", () => {
    assert.equal(justJoinIt.url, "https://justjoin.it/job-offers/remote");
    assert.equal(justJoinIt.name, "justjoinit");
  });

  test("the recorded page yields the company of each offer, without a link", () => {
    assert.deepEqual(justJoinIt.parse(fixture("justjoinit", "remote.html"), SPAIN), [
      { name: "Rublon", link: null },
      { name: "EPAM Systems", link: null },
      { name: "Svitla Systems", link: null },
    ]);
  });

  test("the country does not change the companies", () => {
    const body = fixture("justjoinit", "remote.html");
    assert.deepEqual(justJoinIt.parse(body, SPAIN), justJoinIt.parse(body, PL));
  });

  test("the broken variant, with an empty offers list, yields no company", () => {
    assert.deepEqual(justJoinIt.parse(fixture("justjoinit", "broken.html"), SPAIN), []);
  });

  /** Wraps flight data the way Next.js does: a JSON string inside self.__next_f.push. */
  function page(...chunks: string[]): string {
    return chunks
      .map((chunk) => `<script>self.__next_f.push([1,${JSON.stringify(chunk)}])</script>`)
      .join("");
  }

  test("an offers array split across two pushes is read whole", () => {
    const flight =
      '5:["$","$L1",null,{"offers":[{"companyName":"Acme"},{"companyName":"Glo]bex\\""}]}]\n';

    assert.deepEqual(
      justJoinIt.parse(page(flight.slice(0, 30), flight.slice(30)), SPAIN).map((c) => c.name),
      ["Acme", 'Glo]bex"'],
    );
  });

  test("names are cleaned and filtered like every source", () => {
    const flight = `5:{"offers":[{"companyName":"  Ac\\u0007me "},{"companyName":"..."},{"companyName":"${"A".repeat(101)}"}]}\n`;

    assert.deepEqual(justJoinIt.parse(page(flight), SPAIN), [{ name: "Acme", link: null }]);
  });

  const wrongShapes: [string, string][] = [
    ["a page without flight data", "<html><body>Just Join IT</body></html>"],
    ["flight data without an offers array", page('5:{"jobs":[]}\n')],
    ["an offers value that is not an array", page('5:{"offers":{"a":1}}\n')],
    ["an offers array that is not JSON", page('5:{"offers":[Acme]}\n')],
    ["a flight data chunk that is not a JSON string", 'self.__next_f.push([1,"\\x41"])'],
    ["an offers array that never closes", page('5:{"offers":[{"companyName":"Acme"}\n')],
    ["an offer that is not an object", page('5:{"offers":["Acme"]}\n')],
    ["an offer without a company name", page('5:{"offers":[{"name":"Acme"}]}\n')],
    ["a company name that is not a string", page('5:{"offers":[{"companyName":7}]}\n')],
    [
      "a JSON API response instead of the page",
      JSON.stringify({ data: [{ companyName: "Acme" }] }),
    ],
  ];
  for (const [label, body] of wrongShapes) {
    test(`${label} throws SourceShapeError`, () => {
      assert.throws(() => justJoinIt.parse(body, SPAIN), SourceShapeError);
    });
  }
});
