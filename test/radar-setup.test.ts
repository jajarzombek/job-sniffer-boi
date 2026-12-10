import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const COMMAND_FILE = path.join(import.meta.dirname, "..", ".claude", "commands", "radar-setup.md");

const ALLOWED_TOOLS = [
  "Read",
  "Glob",
  "Write(config/**)",
  "Edit(config/**)",
  "Bash(npm run config:check)",
];

/** The eleven interview topics, in the order of the spec. */
const TOPICS = [
  "Country and currency",
  "Experience, stack and goals",
  "Roles and title keywords",
  "Excluded technologies",
  "Levels",
  "Salary minimum and target",
  "Criteria and weights",
  "Disqualifiers",
  "Extra dossier sections",
  "Discovery sources",
  "Starting watchlist",
];

const FILES = [
  "radar.json",
  "profile.md",
  "filter.json",
  "score.json",
  "research.json",
  "discovery.json",
  "watchlist.json",
];

const CHECK = "`npm run config:check`";
const START_HEADING = "## Start";
const SUMMARY_HEADING = "## Summary and writing";
const CHECK_HEADING = "## Check";

/** The frontmatter block and the body after it; throws when the file has no frontmatter. */
function split(text: string): { frontmatter: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error("no frontmatter");
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

function allowedTools(text: string): string[] {
  const line = /^allowed-tools: (.*)$/m.exec(split(text).frontmatter);
  return line?.[1]?.split(", ") ?? [];
}

/** Each topic heading's title, in file order: `### <n>. <title>`. */
function topicHeadings(text: string): string[] {
  return Array.from(split(text).body.matchAll(/^### \d+\. (.+)$/gm), (match) => match[1] ?? "");
}

/** Where the first topic heading starts in the body, or -1. */
function firstTopicAt(body: string): number {
  return body.search(/^### \d+\. /m);
}

/** The body from `heading` to the next `## ` heading, or null when the heading is missing. */
function section(body: string, heading: string): { at: number; text: string } | null {
  const at = body.search(new RegExp(`^${heading}$`, "m"));
  if (at === -1) return null;
  const rest = body.slice(at + heading.length);
  const end = rest.search(/^## /m);
  return { at, text: end === -1 ? rest : rest.slice(0, end) };
}

/**
 * `npm run config:check` is a step of the start section, which comes before the first topic, and
 * of the check section, which comes after the summary.
 */
function checkRunsFirstAndLast(text: string): boolean {
  const { body } = split(text);
  const start = section(body, START_HEADING);
  const summary = section(body, SUMMARY_HEADING);
  const check = section(body, CHECK_HEADING);
  const topic = firstTopicAt(body);
  return (
    start !== null &&
    summary !== null &&
    check !== null &&
    topic !== -1 &&
    start.at < topic &&
    summary.at < check.at &&
    start.text.includes(CHECK) &&
    check.text.includes(CHECK)
  );
}

/** What the start section must name so the interview never writes to a tracked directory. */
const GUARD_TERMS = [
  "`config.example/`",
  "`test/fixtures/`",
  "`config/`",
  "`JOB_SNIFFER_CONFIG_DIR`",
  "Never write",
];

/** The guard terms the start section does not name; all of them when the section is missing. */
function missingGuardTerms(text: string): string[] {
  const start = section(split(text).body, START_HEADING);
  return GUARD_TERMS.filter((term) => !start?.text.includes(term));
}

function missingFiles(text: string): string[] {
  const { body } = split(text);
  return FILES.filter((name) => !body.includes(`\`${name}\``));
}

const original = fs.readFileSync(COMMAND_FILE, "utf8");

describe("/radar-setup command file", () => {
  test("allowed-tools is exactly Read, Glob, Write(config/**), Edit(config/**) and Bash(npm run config:check)", () => {
    assert.deepEqual(allowedTools(original), ALLOWED_TOOLS);
    assert.match(split(original).frontmatter, /^description: \S/m);
  });

  test("the body names the eleven topics in spec order", () => {
    assert.deepEqual(topicHeadings(original), TOPICS);
  });

  test("the body names each of the seven configuration files", () => {
    assert.deepEqual(missingFiles(original), []);
  });

  test("npm run config:check runs before the first topic and after the summary", () => {
    assert.ok(checkRunsFirstAndLast(original));
  });

  test("the start section stops on a configuration directory inside the repository", () => {
    assert.deepEqual(missingGuardTerms(original), []);
  });
});

describe("/radar-setup structure checks have teeth", () => {
  test("a tool added to or removed from allowed-tools fails", () => {
    for (const changed of [
      original.replace("allowed-tools: Read, ", "allowed-tools: "),
      original.replace(/^(allowed-tools: .*)$/m, "$1, WebFetch"),
      original.replace("Bash(npm run config:check)", "Bash"),
      original.replace("Write(config/**)", "Write"),
    ]) {
      assert.notEqual(changed, original);
      assert.notDeepEqual(allowedTools(changed), ALLOWED_TOOLS);
    }
  });

  test("a missing or moved topic fails", () => {
    const removed = original.replace(/^### \d+\. Levels$/m, "Levels");
    const [first, second] = TOPICS;
    const swapped = original
      .replace(`. ${first ?? ""}\n`, ". @@\n")
      .replace(`. ${second ?? ""}\n`, `. ${first ?? ""}\n`)
      .replace(". @@\n", `. ${second ?? ""}\n`);
    for (const changed of [removed, swapped]) {
      assert.notEqual(changed, original);
      assert.notDeepEqual(topicHeadings(changed), TOPICS);
    }
  });

  test("a configuration file never named fails", () => {
    for (const name of FILES) {
      assert.deepEqual(missingFiles(original.replaceAll(`\`${name}\``, "the file")), [name]);
    }
  });

  test("a config:check missing at the start or at the end fails", () => {
    const { body } = split(original);
    const head = original.slice(0, original.length - body.length);
    /** The file with every config:check in the section under `heading` replaced. */
    const without = (heading: string): string => {
      const found = section(body, heading);
      assert.ok(found);
      const from = found.at + heading.length;
      const to = from + found.text.length;
      return (
        head +
        body.slice(0, from) +
        body.slice(from, to).replaceAll(CHECK, "the check") +
        body.slice(to)
      );
    };
    const startAfterTopics = original
      .replace(`${START_HEADING}\n`, "")
      .replace(SUMMARY_HEADING, `${START_HEADING}\n\nRun ${CHECK}.\n\n${SUMMARY_HEADING}`);
    for (const changed of [
      without(START_HEADING),
      without(CHECK_HEADING),
      startAfterTopics,
      original.replace(SUMMARY_HEADING, "## Writing"),
    ]) {
      assert.notEqual(changed, original);
      assert.equal(checkRunsFirstAndLast(changed), false);
    }
  });

  test("a start section without the tracked-directory rule fails", () => {
    const { body } = split(original);
    const head = original.slice(0, original.length - body.length);
    const start = section(body, START_HEADING);
    assert.ok(start);
    const from = start.at + START_HEADING.length;
    const to = from + start.text.length;
    for (const term of GUARD_TERMS) {
      const changed =
        head + body.slice(0, from) + body.slice(from, to).replaceAll(term, "@@") + body.slice(to);
      assert.notEqual(changed, original);
      assert.deepEqual(missingGuardTerms(changed), [term]);
    }
  });
});
