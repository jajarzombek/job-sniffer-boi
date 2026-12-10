import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { boardUrl, dossierFileName, renderDossier } from "../src/dossier.ts";
import type { Claim, Findings } from "../src/prompts/research.ts";
import { sectionsFor } from "../src/sections.ts";

describe("dossierFileName", () => {
  test("joins the ATS and the slug", () => {
    assert.equal(dossierFileName("ashby", "n8n"), "ashby-n8n.md");
  });

  test("lower-cases the slug and replaces characters outside a-z, 0-9 and - with -", () => {
    assert.equal(dossierFileName("greenhouse", "My.Co_x"), "greenhouse-my-co-x.md");
  });

  test("a slug with ../ cannot leave the directory", () => {
    for (const slug of ["../etc/passwd", "..", "a/../../b", "..\\x"]) {
      const file = dossierFileName("lever", slug);
      assert.ok(!file.includes("/") && !file.includes("\\") && !file.includes(".."), file);
      assert.match(file, /^lever-[a-z0-9-]+\.md$/);
    }
  });
});

describe("boardUrl", () => {
  test("gives the public board URL for each supported ATS", () => {
    assert.equal(boardUrl("ashby", "n8n"), "https://jobs.ashbyhq.com/n8n");
    assert.equal(boardUrl("greenhouse", "gitlab"), "https://job-boards.greenhouse.io/gitlab");
    assert.equal(boardUrl("lever", "mistral"), "https://jobs.lever.co/mistral");
    assert.equal(boardUrl("workable", "huggingface"), "https://apply.workable.com/huggingface/");
  });

  test("encodes the slug", () => {
    assert.equal(boardUrl("ashby", "a b/c"), "https://jobs.ashbyhq.com/a%20b%2Fc");
  });

  test("is null for another ATS", () => {
    assert.equal(boardUrl("recruitee", "acme"), null);
  });
});

const company = { name: "n8n", ats: "ashby", slug: "n8n", boardUrl: boardUrl("ashby", "n8n") };
const meta = { researchedAt: "2026-12-03", model: "opus" };
const prosCons = { pros: ["Real ML work."], cons: ["Salary below target."] };
const SPAIN = { code: "ES", name: "Spain" };
const ON_CALL = {
  key: "on_call",
  heading: "On-call and incidents",
  description: "how on-call work is organised and paid",
};
/** The fixed sections for Spain and the extra section `on_call`. */
const SECTIONS = sectionsFor(SPAIN, [ON_CALL]);

function findings(): Findings {
  const sections: Findings["sections"] = Object.fromEntries(
    SECTIONS.map(({ key }) => [key, [] as Claim[]]),
  );
  sections.product_customers = [
    { text: "Workflow automation.", sources: ["https://a.example/1", "https://b.example/2"] },
    { text: "Used by 3,000 companies.", sources: ["https://b.example/2"] },
  ];
  sections.funding_revenue = [
    { text: "Series C in 2025.", sources: ["https://c.example/3", "https://a.example/1"] },
  ];
  return { summary: "Berlin-based automation company.", website: "https://n8n.io", sections };
}

const lines = (text: string) => text.split("\n");

describe("renderDossier", () => {
  const text = renderDossier(company, findings(), prosCons, meta, SECTIONS);

  test("starts with a header naming the company, date, model, board URL and website", () => {
    const head = lines(text).slice(0, 8).join("\n");
    assert.match(head, /^# n8n$/m);
    assert.match(head, /^- Researched: 2026-12-03$/m);
    assert.match(head, /^- Model: opus$/m);
    assert.match(head, /^- Board: <https:\/\/jobs\.ashbyhq\.com\/n8n>$/m);
    assert.match(head, /^- Website: <https:\/\/n8n\.io>$/m);
  });

  test("shows the summary", () => {
    assert.match(text, /^Summary: Berlin-based automation company\.$/m);
  });

  test("a missing website and an unsupported ATS are shown as unknown", () => {
    const other = renderDossier(
      { ...company, ats: "recruitee", boardUrl: null },
      { ...findings(), website: null },
      prosCons,
      meta,
      SECTIONS,
    );
    assert.match(other, /^- Board: unknown$/m);
    assert.match(other, /^- Website: unknown$/m);
  });

  test("has the section headings in order, then pros and cons, then sources", () => {
    const headings = lines(text).filter((line) => line.startsWith("## "));
    assert.deepEqual(headings, [
      ...SECTIONS.map(({ heading }) => `## ${heading}`),
      "## Pros and cons for you",
      "## Sources",
    ]);
  });

  test("heads the hiring section with the configured country", () => {
    assert.match(text, /^## Hiring from Spain$/m);
    assert.doesNotMatch(text, /Poland/);
  });

  test("puts the extra section under its configured heading just before Downsides", () => {
    const headings = lines(text).filter((line) => line.startsWith("## "));
    assert.deepEqual(headings.slice(6, 10), [
      "## Hiring from Spain",
      "## On-call and incidents",
      "## Downsides",
      "## Pros and cons for you",
    ]);
    assert.doesNotMatch(text, /AI\/ML/);
  });

  test("escapes Markdown in the configured country name", () => {
    const country = { code: "ES", name: "<b>Spain</b>\n# [x]" };
    const rendered = renderDossier(company, findings(), prosCons, meta, sectionsFor(country, []));
    assert.match(rendered, /^## Hiring from \\<b\\>Spain\\<\/b\\> \\# \\\[x\\\]$/m);
  });

  test("escapes a configured heading like claim text", () => {
    const extra = { ...ON_CALL, heading: "<b>On-call</b>" };
    const rendered = renderDossier(
      company,
      findings(),
      prosCons,
      meta,
      sectionsFor(SPAIN, [extra]),
    );
    assert.match(rendered, /^## \\<b\\>On-call\\<\/b\\>$/m);
    assert.doesNotMatch(rendered, /<b>/);
  });

  test("a section the findings lack says Not researched yet.", () => {
    const stored = findings();
    delete stored.sections.on_call;
    const rendered = renderDossier(company, stored, prosCons, meta, SECTIONS);
    const part = rendered.slice(
      rendered.indexOf("## On-call and incidents"),
      rendered.indexOf("## Downsides"),
    );
    assert.equal(part.trim(), "## On-call and incidents\n\nNot researched yet.");
  });

  test("an empty section says Nothing found.", () => {
    const layoffs = text.slice(text.indexOf("## Layoffs"), text.indexOf("## Employee reviews"));
    assert.equal(layoffs.trim(), "## Layoffs\n\nNothing found.");
  });

  test("claims cite a deduplicated source list numbered by first citation", () => {
    assert.match(text, /^- Workflow automation\. \[1\]\[2\]$/m);
    assert.match(text, /^- Used by 3,000 companies\. \[2\]$/m);
    assert.match(text, /^- Series C in 2025\. \[3\]\[1\]$/m);
    const sources = text.slice(text.indexOf("## Sources"));
    assert.equal(
      sources.trim(),
      [
        "## Sources",
        "",
        "1. <https://a.example/1>",
        "2. <https://b.example/2>",
        "3. <https://c.example/3>",
      ].join("\n"),
    );
  });

  test("lists the pros and cons", () => {
    const part = text.slice(text.indexOf("## Pros and cons for you"), text.indexOf("## Sources"));
    assert.equal(
      part.trim(),
      [
        "## Pros and cons for you",
        "",
        "### Pros",
        "",
        "- Real ML work.",
        "",
        "### Cons",
        "",
        "- Salary below target.",
      ].join("\n"),
    );
  });

  test("ends with a single newline", () => {
    assert.ok(text.endsWith(">\n") && !text.endsWith("\n\n"));
  });

  test("escapes Markdown and HTML in Claude's text and turns control characters into spaces", () => {
    const hostile = findings();
    hostile.sections.downsides = [
      {
        text: "See [click](https://evil.example) and <img src=x>\u0007 *bold* _it_ `code` # | \\",
        sources: ["https://a.example/1"],
      },
    ];
    const rendered = renderDossier(
      { ...company, name: "<b>Acme</b>\r\n# Owned" },
      { ...hostile, summary: "[x](https://evil.example)" },
      { pros: ["<script>alert(1)</script>"], cons: ["![img](https://evil.example/i.png)"] },
      meta,
      SECTIONS,
    );
    assert.ok(
      rendered.includes(
        "- See \\[click\\](https://evil.example) and \\<img src=x\\>  \\*bold\\* \\_it\\_ \\`code\\` \\# \\| \\\\ [1]",
      ),
    );
    assert.match(rendered, /^# \\<b\\>Acme\\<\/b\\> {2}\\# Owned$/m);
    assert.match(rendered, /^Summary: \\\[x\\\]\(https:\/\/evil\.example\)$/m);
    assert.match(rendered, /^- \\<script\\>alert\(1\)\\<\/script\\>$/m);
    assert.match(rendered, /^- !\\\[img\\\]\(https:\/\/evil\.example\/i\.png\)$/m);
    assert.ok(!rendered.includes("\u0007") && !rendered.includes("\r"));
    assert.ok(!/(^|[^\\])[<[]/.test(rendered.replace(/<https:\/\/[^>]+>|\[\d+\]/g, "")));
  });
});
