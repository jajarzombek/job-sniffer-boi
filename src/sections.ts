import fs from "node:fs";
import type { RadarConfig } from "./radar.ts";
import { KEY_PATTERN } from "./score.ts";

/** One dossier section: its key in the findings answer, its heading and what the prompt asks for. */
export interface Section {
  key: string;
  heading: string;
  description: string;
}

/**
 * The fixed sections, in prompt order. `<country>` in a heading or description stands for the
 * radar country's name; `sectionsFor` fills it in. `downsides` asks for what the others did not
 * cover, so it stays last. They are not part of `findingsHash`: bump `FINDINGS_PROMPT_VERSION`
 * when a fixed key, heading or description changes.
 */
export const FIXED_SECTIONS: readonly Section[] = [
  {
    key: "product_customers",
    heading: "Product and customers",
    description: "what the company sells and to whom",
  },
  {
    key: "projects",
    heading: "Projects",
    description: "notable engineering projects, open source and technical blog posts",
  },
  {
    key: "funding_revenue",
    heading: "Funding and revenue",
    description: "funding rounds, investors, revenue and profitability",
  },
  { key: "layoffs", heading: "Layoffs", description: "layoffs and hiring freezes" },
  {
    key: "employee_reviews",
    heading: "Employee reviews",
    description: "what current and former employees say (review sites, forums)",
  },
  {
    key: "remote_culture",
    heading: "Remote work culture",
    description: "how remote work is organised: time zones, async work, offsites",
  },
  {
    key: "hiring_country",
    heading: "Hiring from <country>",
    description:
      "whether someone living in <country> can be hired: staff, entity or office in <country>, countries named in job ads, employment form (local contract, EOR such as Deel or Remote, B2B contractor), published pay ranges and the region they apply to, required core hours, and how often and how long staff travel",
  },
  { key: "downsides", heading: "Downsides", description: "risks and red flags not covered above" },
];

const MAX_SECTIONS = 6;
const MAX_HEADING = 80;
const MAX_DESCRIPTION = 400;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads and validates `research.json`, the extra dossier sections; throws an error naming the
 * file, the entry and the problem.
 */
export function loadResearchConfig(file: string): Section[] {
  const fail = (reason: string): never => {
    throw new Error(`Invalid research config ${file}: ${reason}`);
  };
  const checkLine = (value: unknown, field: string, max: number, label: string): string => {
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      /[\r\n]/.test(value) ||
      value.length > max
    ) {
      return fail(
        `${label}: "${field}" must be one non-empty line of at most ${String(max)} characters`,
      );
    }
    return value;
  };

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return fail(`cannot read the file (${(error as Error).message})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return fail(`not valid JSON (${(error as Error).message})`);
  }
  if (!Array.isArray(data) || data.length > MAX_SECTIONS) {
    return fail(`must be a list of 0 to ${String(MAX_SECTIONS)} sections`);
  }

  const sections: Section[] = [];
  const keys = new Set<string>();
  for (const [index, entry] of (data as unknown[]).entries()) {
    const position = `[${String(index)}]`;
    if (!isObject(entry)) return fail(`${position}: must be an object`);
    const { key } = entry;
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
      return fail(
        `${position}: "key" must be a lower-case letter followed by up to 39 lower-case letters, digits or underscores`,
      );
    }
    const label = `section "${key}"`;
    if (keys.has(key)) fail(`${label}: the key is repeated`);
    keys.add(key);
    if (FIXED_SECTIONS.some((section) => section.key === key)) {
      fail(`${label}: ${key} is a fixed section`);
    }
    const allowed = ["key", "heading", "description"];
    const problems = [
      ...Object.keys(entry)
        .filter((name) => !allowed.includes(name))
        .map((name) => `"${name}" is not a known key`),
      ...allowed.filter((name) => !(name in entry)).map((name) => `"${name}" is missing`),
    ];
    if (problems.length > 0) fail(`${label}: ${problems.join("; ")}`);
    sections.push({
      key,
      heading: checkLine(entry.heading, "heading", MAX_HEADING, label),
      description: checkLine(entry.description, "description", MAX_DESCRIPTION, label),
    });
  }
  return sections;
}

/**
 * Every dossier section in prompt order: the fixed sections with the radar country filled in,
 * and the extras, in their order, just before `downsides`.
 */
export function sectionsFor(
  country: RadarConfig["country"],
  extras: readonly Section[],
): Section[] {
  const fixed = FIXED_SECTIONS.map((section) => ({
    key: section.key,
    heading: section.heading.replaceAll("<country>", country.name),
    description: section.description.replaceAll("<country>", country.name),
  }));
  return [...fixed.slice(0, -1), ...extras, ...fixed.slice(-1)];
}
