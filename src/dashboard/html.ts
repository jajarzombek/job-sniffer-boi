import {
  STATUSES,
  type CompanyResearch,
  type CompanyRow,
  type FilterReason,
  type OfferDetail,
  type OfferStatus,
  type StoredDossier,
} from "../db.ts";
import { boardUrl } from "../dossier.ts";
import { sectionClaims } from "../prompts/research.ts";
import type { Section } from "../sections.ts";
import { weightedScore, type CriterionDef } from "../score.ts";
import { formatLocations, postingLink, ruleNames } from "./view.ts";
import type { ListFilters, ListView } from "./view.ts";

const DASH = "-";

/** What the list page needs besides the rows: the select options and the current filters. */
export interface ListForm {
  companies: { id: number; name: string }[];
  filters: ListFilters;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape text for HTML content and double-quoted attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** Every page: the stylesheet, the header with the home link, the content in `<main>`. */
function page(title: string, body: string, width: "wide" | "narrow" = "narrow"): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="top"><a class="home" href="/">Job sniffer boi</a></header>
<main${width === "wide" ? ' class="wide"' : ""}>
${body}
</main>
</body>
</html>
`;
}

/** Breadcrumb from the list: each link given as HTML, the current page as escaped text. */
function crumbs(links: string[], current: string): string {
  const parts = [
    '<a href="/">Offers</a>',
    ...links,
    `<span aria-current="page">${escapeHtml(current)}</span>`,
  ];
  return `<nav class="crumbs" aria-label="Breadcrumb">${parts.join(" / ")}</nav>`;
}

function card(body: string): string {
  return `<section class="card">\n${body}\n</section>`;
}

function badge(kind: string, label: string, title?: string): string {
  const hint = title === undefined ? "" : ` title="${escapeHtml(title)}"`;
  return `<span class="badge ${kind}"${hint}>${escapeHtml(label)}</span>`;
}

function statusBadge(status: OfferStatus): string {
  return badge(`status-${status}`, status);
}

function text(value: string | null): string {
  return value === null || value === "" ? DASH : escapeHtml(value);
}

/** The list's posting cell: a link named `label` for an https URL, `Link not https` otherwise. */
function shortPostingHtml(url: string, label: string): string {
  const link = postingLink(url);
  return link === null
    ? `<span title="${escapeHtml(url)}">Link not https</span>`
    : `<a href="${escapeHtml(link)}" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

/** A link for an https URL, the escaped URL as plain text otherwise. */
function postingHtml(url: string): string {
  const link = postingLink(url);
  const shown = escapeHtml(url);
  return link === null
    ? shown
    : `<a href="${escapeHtml(link)}" rel="noopener noreferrer">${shown}</a>`;
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? "" : "s"}`;
}

function lastScanText(lastScan: string | undefined): string {
  if (lastScan === undefined) return "No scan yet";
  return `Last scan: ${escapeHtml(lastScan.slice(0, 10))} ${escapeHtml(lastScan.slice(11, 16))} UTC`;
}

/** The status options, with `chosen` selected. */
function statusOptions(chosen: OfferStatus | undefined): string {
  return STATUSES.map((s) => {
    const selected = s === chosen ? " selected" : "";
    return `<option value="${s}"${selected}>${s}</option>`;
  }).join("\n");
}

/** The hidden field every write form carries; the token never goes into a URL. */
function tokenField(token: string): string {
  return `<input type="hidden" name="token" value="${escapeHtml(token)}">`;
}

function checkbox(name: string, label: string, checked: boolean | undefined): string {
  return `<label><input type="checkbox" name="${name}" value="1"${checked === true ? " checked" : ""}> ${label}</label>`;
}

function filterForm({ companies, filters }: ListForm): string {
  const options = companies
    .map((c) => {
      const selected = c.id === filters.companyId ? " selected" : "";
      return `<option value="${String(c.id)}"${selected}>${escapeHtml(c.name)}</option>`;
    })
    .join("\n");
  return `<form method="get" action="/" class="filters">
<label>Company <select name="company">
<option value="">All companies</option>
${options}
</select></label>
<label>Title <input type="search" name="q" value="${escapeHtml(filters.q ?? "")}" maxlength="200"></label>
<label>Status <select name="status">
<option value="">All but rejected</option>
${statusOptions(filters.status)}
</select></label>
<fieldset>
<legend>Show</legend>
${checkbox("gone", "gone", filters.gone)}
${checkbox("disqualified", "disqualified", filters.disqualified)}
${checkbox("filtered", "filtered out", filters.filtered)}
</fieldset>
<button type="submit">Filter</button>
<a href="/">Reset</a>
</form>`;
}

/** Each reason as `rule: detail`, for a badge's hover hint. */
function reasonHint(reasons: FilterReason[]): string {
  return reasons.map((r) => `${r.rule}: ${r.detail}`).join("; ");
}

function scoreClass(score: number | null): string {
  if (score === null) return "";
  if (score >= 75) return " score-high";
  return score >= 50 ? " score-mid" : " score-low";
}

type Row = ListView["rows"][number];

/** The marks under a row's title: hard filter, disqualifiers, gone, other postings. */
function rowMarks(r: Row): string {
  const marks: string[] = [];
  // A rejected row names the rules that rejected it, a listed one the rules that lacked data.
  const outcome = r.verdict === "reject" ? "reject" : "unknown";
  const reasons = r.filterReasons.filter((reason) => reason.outcome === outcome);
  const rules = ruleNames(r.filterReasons, outcome).join(", ");
  if (r.verdict === "reject") {
    const label = rules === "" ? "filtered out" : `filtered out: ${rules}`;
    marks.push(badge("badge-filtered", label, reasonHint(reasons)));
  } else if (rules !== "") {
    marks.push(badge("badge-unknown", `unknown: ${rules}`, reasonHint(reasons)));
  }
  if (r.disqualifiers.length > 0) {
    marks.push(badge("badge-disqualified", `disqualified: ${r.disqualifiers.join(", ")}`));
  }
  if (r.goneAt !== null) marks.push(badge("badge-gone", `gone ${r.goneAt}`));
  if (r.otherPostings > 0) marks.push(postingsBadge(r.otherPostings));
  return marks.length === 0 ? "" : `\n<div class="marks">${marks.join("")}</div>`;
}

function postingsBadge(n: number): string {
  return badge("badge-postings", `+${String(n)} posting${n === 1 ? "" : "s"}`);
}

/** The company's other offers, folded under its row. */
function companyMore(r: Row): string {
  if (r.sameCompany.length === 0) return "";
  const items = r.sameCompany.map((o) => {
    const newMark = o.isNew ? `${badge("badge-new", "new")} ` : "";
    const postings = o.otherPostings > 0 ? ` ${postingsBadge(o.otherPostings)}` : "";
    return `<li><span class="more-score${scoreClass(o.score)}">${o.score === null ? DASH : String(o.score)}</span> ${newMark}<a href="/offers/${String(o.id)}">${escapeHtml(o.title)}</a>${postings}</li>`;
  });
  return `\n<details class="company-more"><summary>+${String(r.sameCompany.length)} more at ${escapeHtml(r.companyName)}</summary>\n<ul>\n${items.join("\n")}\n</ul></details>`;
}

function listRow(r: Row): string {
  const muted = r.goneAt !== null || r.disqualifiers.length > 0 || r.verdict === "reject";
  const newMark = r.isNew ? `${badge("badge-new", "new")} ` : "";
  const { shown, more, full } = r.locations;
  const moreText = more === 0 ? "" : ` <span class="more">+${String(more)} more</span>`;
  return `<tr${muted ? ' class="muted"' : ""}>
<td class="c-score${scoreClass(r.score)}" data-label="Score">${r.score === null ? DASH : String(r.score)}</td>
<td class="c-title" data-label="Title">${newMark}<a href="/offers/${String(r.id)}">${escapeHtml(r.title)}</a>${rowMarks(r)}${companyMore(r)}</td>
<td class="c-company" data-label="Company"><a href="/companies/${String(r.companyId)}">${escapeHtml(r.companyName)}</a></td>
<td class="c-loc" data-label="Locations" title="${escapeHtml(full)}">${escapeHtml(shown.join(", "))}${moreText}</td>
<td class="c-comp" data-label="Compensation">${text(r.compensation)}</td>
<td class="c-status" data-label="Status">${statusBadge(r.status)}</td>
<td class="c-seen" data-label="Seen"><time datetime="${escapeHtml(r.firstSeen)}">${escapeHtml(r.firstSeen)}</time></td>
<td class="c-post" data-label="Posting">${shortPostingHtml(r.url, r.postingLabel)}</td>
</tr>`;
}

const COLUMNS: [string, string][] = [
  ["c-score", "Score"],
  ["c-title", "Title"],
  ["c-company", "Company"],
  ["c-loc", "Locations"],
  ["c-comp", "Compensation"],
  ["c-status", "Status"],
  ["c-seen", "Seen"],
  ["c-post", "Posting"],
];

export function listPage(view: ListView, form: ListForm): string {
  const table =
    view.rows.length === 0
      ? "<p>No offers match.</p>"
      : `<table class="offers">
<colgroup>
${COLUMNS.map(([c]) => `<col class="${c}">`).join("\n")}
</colgroup>
<thead><tr>
${COLUMNS.map(([c, name]) => `<th class="${c}">${name}</th>`).join("\n")}
</tr></thead>
<tbody>
${view.rows.map(listRow).join("\n")}
</tbody>
</table>`;
  const hidden =
    form.filters.filtered === true
      ? ""
      : `, ${String(view.hiddenByFilter)} hidden by the hard filter`;
  return page(
    "Job sniffer boi",
    `<h1>Offers</h1>
${filterForm(form)}
<p class="summary">${plural(view.shown, "offer")} shown, ${String(view.newCount)} new${hidden}. ${lastScanText(view.lastScan)}.</p>
${table}`,
    "wide",
  );
}

function date(iso: string | null): string {
  return iso === null ? DASH : escapeHtml(iso.slice(0, 10));
}

/** Shown instead of the weighted score when the stored score lacks a configured criterion. */
const OTHER_CRITERIA = "Scored with other criteria; it will be scored again at a later scan.";

function scoreSection(score: OfferDetail["score"], criteria: readonly CriterionDef[]): string {
  if (score === null) return "<h2>Score</h2>\n<p>Not scored yet.</p>";
  const ratings = Object.fromEntries(
    Object.entries(score.ratings).map(([key, entry]) => [key, entry.rating]),
  );
  const weight = new Map(criteria.map((c) => [c.key, c.weight]));
  // Stored ratings in configured order, then any criterion no longer configured.
  const keys = [
    ...criteria.map((c) => c.key).filter((key) => Object.hasOwn(ratings, key)),
    ...Object.keys(ratings).filter((key) => !weight.has(key)),
  ];
  const rows = keys
    .map((key) => {
      const entry = Object.hasOwn(score.ratings, key) ? score.ratings[key] : undefined;
      const w = weight.get(key);
      return `<tr class="criterion">
<td>${escapeHtml(key)}</td>
<td>${String(entry?.rating)}</td>
<td>${w === undefined ? DASH : String(w)}</td>
<td>${escapeHtml(entry?.reason ?? "")}</td>
</tr>`;
    })
    .join("\n");
  const weighted = weightedScore(ratings, criteria);
  const disqualifiers =
    score.disqualifiers.length === 0
      ? "<p>No disqualifiers.</p>"
      : `<ul>\n${score.disqualifiers
          .map((d) => `<li><strong>${escapeHtml(d.name)}</strong>: ${escapeHtml(d.reason)}</li>`)
          .join("\n")}\n</ul>`;
  return `<h2>Score</h2>
<p class="weighted">${weighted === null ? OTHER_CRITERIA : `Weighted score: ${String(weighted)}.`} Scored ${date(score.scoredAt)}.</p>
<table>
<thead><tr><th>Criterion</th><th>Rating</th><th>Weight</th><th>Reason</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<h3>Disqualifiers</h3>
${disqualifiers}`;
}

/** The research status in one line for the offer page. */
function researchLine({ dossier, queue }: CompanyResearch): string {
  const queued = queue === null ? "" : `, queued again since ${date(queue.queuedAt)}`;
  if (dossier !== null) return `Researched on ${date(dossier.findingsAt)}${queued}`;
  if (queue !== null) return `Queued for research since ${date(queue.queuedAt)}`;
  return "Not researched";
}

/**
 * The status and note form. The newline after `<textarea>` is dropped by the HTML parser, so a
 * note that starts with a line break keeps it.
 */
function trackingForm(offer: OfferDetail, token: string): string {
  const saved =
    offer.trackingUpdatedAt === null
      ? "Never saved"
      : `Last saved ${date(offer.trackingUpdatedAt)}`;
  return `<section class="card">
<h2>Your tracking</h2>
<form method="post" action="/offers/${String(offer.id)}/tracking">
${tokenField(token)}
<label>Status <select name="status">
${statusOptions(offer.status)}
</select></label>
<label for="note">Note</label>
<textarea name="note" maxlength="4000" id="note">
${escapeHtml(offer.note)}</textarea>
<button type="submit">Save</button>
<span class="summary">${saved}.</span>
</form>
</section>`;
}

/** The hard filter's verdict, its date and each reason; reason details are untrusted text. */
function hardFilterSection(offer: OfferDetail): string {
  const on = offer.filteredAt === null ? "" : ` on ${date(offer.filteredAt)}`;
  let body: string;
  if (offer.verdict === null) {
    body = "<p>Not checked by the hard filter.</p>";
  } else {
    const line =
      offer.verdict === "reject"
        ? `The hard filter rejected this offer${on}.`
        : `This offer passed the hard filter${on}.`;
    const reasons =
      offer.filterReasons.length === 0
        ? "<p>No reasons.</p>"
        : `<table>
<thead><tr><th>Rule</th><th>Outcome</th><th>Detail</th></tr></thead>
<tbody>
${offer.filterReasons
  .map(
    (r) => `<tr>
<td>${escapeHtml(r.rule)}</td>
<td>${escapeHtml(r.outcome)}</td>
<td>${escapeHtml(r.detail)}</td>
</tr>`,
  )
  .join("\n")}
</tbody>
</table>`;
    body = `<p>${line}</p>\n${reasons}`;
  }
  return `<section class="card hard-filter">
<h2>Hard filter</h2>
${body}
</section>`;
}

export function offerPage(
  offer: OfferDetail,
  criteria: readonly CriterionDef[],
  research: CompanyResearch,
  token: string,
): string {
  const marks = [statusBadge(offer.status)];
  if (offer.verdict === "reject") marks.push(badge("badge-filtered", "filtered out"));
  if (offer.verdict === "pass") marks.push(badge("badge-passed", "passed"));
  if (offer.goneAt !== null)
    marks.push(badge("badge-gone", `gone since ${offer.goneAt.slice(0, 10)}`));
  const company = `<a href="/companies/${String(offer.companyId)}">${escapeHtml(offer.companyName)}</a>`;
  const fields: [string, string][] = [
    ["Company", company],
    ["Research", researchLine(research)],
    ["Locations", escapeHtml(formatLocations(offer.locations))],
    ["Compensation", text(offer.compensation)],
    ["Posting", postingHtml(offer.url)],
    ["Department", text(offer.department)],
    ["Team", text(offer.team)],
    ["Employment type", text(offer.employmentType)],
    ["Workplace type", text(offer.workplaceType)],
    ["Published", date(offer.publishedAt)],
    ["First seen", date(offer.firstSeenAt)],
    ["Last seen", date(offer.lastSeenAt)],
  ];
  const list = fields.map(([k, v]) => `<dt>${k}</dt>\n<dd>${v}</dd>`).join("\n");
  return page(
    offer.title,
    `${crumbs([company], offer.title)}
<h1>${escapeHtml(offer.title)}</h1>
<div class="marks">${marks.join("")}</div>
<section class="card">
<dl>
${list}
</dl>
</section>
${hardFilterSection(offer)}
${trackingForm(offer, token)}
<section class="card">
${scoreSection(offer.score, criteria)}
</section>
<section class="card">
<h2>Description</h2>
<pre class="description">${text(offer.description)}</pre>
</section>`,
  );
}

/** The queue entry as one sentence, with the last failure reason when there is one. */
function queueText(queue: NonNullable<CompanyResearch["queue"]>, again: boolean): string {
  const attempts = plural(queue.attempts, "failed attempt");
  const failure =
    queue.lastError === null ? "" : `\n<p>Last failure: ${escapeHtml(queue.lastError)}</p>`;
  const line =
    queue.reason === "requested"
      ? `Research requested on ${date(queue.queuedAt)}, ${attempts}. <code>npm run research</code> researches it.`
      : `Queued${again ? " again" : ""} since ${date(queue.queuedAt)}, ${attempts}.`;
  return `<p>${line}</p>${failure}`;
}

/** Only queues the company; the research itself runs in the user's next `npm run research`. */
function researchForm(company: CompanyRow, token: string): string {
  return `<form method="post" action="/companies/${String(company.id)}/research">
${tokenField(token)}
<button type="submit">Research now</button>
<span class="summary">Queues the company first for the next <code>npm run research</code>.</span>
</form>`;
}

/**
 * The stored dossier: rendered from the validated answers, never from the Markdown file.
 * `sections` are the configured sections in prompt order (`sectionsFor`); a stored section no
 * longer configured is not shown.
 */
function dossierHtml(dossier: StoredDossier, sections: readonly Section[]): string {
  const { findings, prosCons } = dossier;
  const sources: string[] = [];
  const cite = (url: string): string => {
    if (!sources.includes(url)) sources.push(url);
    return `[${String(sources.indexOf(url) + 1)}]`;
  };
  const items = (list: string[]) =>
    `<ul>\n${list.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n")}\n</ul>`;
  const sectionCards = sections
    .map(({ key, heading }) => {
      const claims = sectionClaims(findings, key);
      const body =
        claims === undefined
          ? "<p>Not researched yet.</p>"
          : claims.length === 0
            ? "<p>Nothing found.</p>"
            : `<ul>\n${claims
                .map(
                  (claim) =>
                    `<li>${escapeHtml(claim.text)} ${claim.sources.map(cite).join("")}</li>`,
                )
                .join("\n")}\n</ul>`;
      return card(`<h3>${escapeHtml(heading)}</h3>\n${body}`);
    })
    .join("\n");
  return `${card(`<p>Researched: findings ${date(dossier.findingsAt)}, pros and cons ${date(dossier.prosConsAt)}, model ${escapeHtml(dossier.model)}, file companies/${escapeHtml(dossier.file)}.</p>
<dl>
<dt>Website</dt>
<dd>${findings.website === null ? DASH : postingHtml(findings.website)}</dd>
</dl>
<p>${escapeHtml(findings.summary)}</p>`)}
${sectionCards}
${card(`<h3>Pros and cons for you</h3>
<h4>Pros</h4>
${items(prosCons.pros)}
<h4>Cons</h4>
${items(prosCons.cons)}`)}
${card(`<h3>Sources</h3>
<ol class="sources">
${sources.map((url) => `<li>${postingHtml(url)}</li>`).join("\n")}
</ol>`)}`;
}

/** The company page; `sections` are the dossier sections in prompt order (`sectionsFor`). */
export function companyPage(
  company: CompanyRow,
  offers: { id: number; title: string }[],
  research: CompanyResearch,
  token: string,
  sections: readonly Section[],
): string {
  const offerList =
    offers.length === 0
      ? "<p>No open offers.</p>"
      : `<ul>\n${offers
          .map((o) => `<li><a href="/offers/${String(o.id)}">${escapeHtml(o.title)}</a></li>`)
          .join("\n")}\n</ul>`;
  const { dossier, queue } = research;
  const status = [
    dossier === null && queue === null ? "<p>Not researched.</p>" : "",
    queue === null ? "" : queueText(queue, dossier !== null),
    queue?.reason === "requested" || boardUrl(company.ats, company.slug) === null
      ? ""
      : researchForm(company, token),
  ]
    .filter((part) => part !== "")
    .join("\n");
  return page(
    company.name,
    `${crumbs([], company.name)}
<h1>${escapeHtml(company.name)}</h1>
${card(`<h2>Open offers</h2>\n${offerList}`)}
<h2>Research</h2>
${status === "" ? "" : card(status)}
${dossier === null ? "" : dossierHtml(dossier, sections)}`,
  );
}
