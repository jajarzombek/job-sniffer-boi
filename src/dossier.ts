import {
  type Findings,
  type ProsCons,
  type ResearchCompany,
  sectionClaims,
} from "./prompts/research.ts";
import type { Section } from "./sections.ts";

/** `<ats>-<slug>.md`, lower case, every character outside `a-z`, `0-9` and `-` replaced by `-`. */
export function dossierFileName(ats: string, slug: string): string {
  const safe = (text: string) => text.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `${safe(ats)}-${safe(slug)}.md`;
}

const BOARDS: Record<string, (slug: string) => string> = {
  ashby: (slug) => `https://jobs.ashbyhq.com/${slug}`,
  greenhouse: (slug) => `https://job-boards.greenhouse.io/${slug}`,
  lever: (slug) => `https://jobs.lever.co/${slug}`,
  workable: (slug) => `https://apply.workable.com/${slug}/`,
};

/** The public job board URL of a supported ATS, null for any other. */
export function boardUrl(ats: string, slug: string): string | null {
  const board = Object.hasOwn(BOARDS, ats) ? BOARDS[ats] : undefined;
  return board ? board(encodeURIComponent(slug)) : null;
}

/**
 * Claude's text as inert Markdown: control characters become spaces, and the characters that
 * form links, HTML, code, emphasis, headings and tables get a backslash.
 */
function escapeMarkdown(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/[\\`*_[\]<>#|]/g, "\\$&");
}

/** URLs here passed the schema's https check, so they are safe as autolinks. */
const link = (url: string | null) => (url === null ? "unknown" : `<${url}>`);

/**
 * The dossier Markdown from validated answers. Sources are deduplicated and numbered in order
 * of first citation. `meta.researchedAt` is the findings date (YYYY-MM-DD); `sections` are the
 * sections in prompt order (`sectionsFor`), each under its heading, escaped like Claude's text.
 */
export function renderDossier(
  company: ResearchCompany,
  findings: Findings,
  prosCons: ProsCons,
  meta: { researchedAt: string; model: string },
  sections: readonly Section[],
): string {
  const sources: string[] = [];
  const cite = (url: string): string => {
    if (!sources.includes(url)) sources.push(url);
    return `[${String(sources.indexOf(url) + 1)}]`;
  };
  const list = (items: string[]) => items.map((item) => `- ${escapeMarkdown(item)}`).join("\n");

  const parts = [
    `# ${escapeMarkdown(company.name)}`,
    [
      `- Researched: ${escapeMarkdown(meta.researchedAt)}`,
      `- Model: ${escapeMarkdown(meta.model)}`,
      `- Board: ${link(company.boardUrl)}`,
      `- Website: ${link(findings.website)}`,
    ].join("\n"),
    `Summary: ${escapeMarkdown(findings.summary)}`,
    ...sections.flatMap(({ key, heading }) => {
      const claims = sectionClaims(findings, key);
      const body =
        claims === undefined
          ? "Not researched yet."
          : claims.length === 0
            ? "Nothing found."
            : claims
                .map(
                  (claim) => `- ${escapeMarkdown(claim.text)} ${claim.sources.map(cite).join("")}`,
                )
                .join("\n");
      return [`## ${escapeMarkdown(heading)}`, body];
    }),
    "## Pros and cons for you",
    "### Pros",
    list(prosCons.pros),
    "### Cons",
    list(prosCons.cons),
    "## Sources",
    sources.map((url, index) => `${String(index + 1)}. ${link(url)}`).join("\n"),
  ];
  return `${parts.join("\n\n")}\n`;
}
