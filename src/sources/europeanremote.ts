import { type Source, toCompanies } from "./types.ts";

/** A table row that starts with a linked name: `| [Name](https://europeanremote.com/teams/slug) |`. */
const ROW = /^\|\s*\[([^\]\n]*)\]\(([^)\s]*)\)\s*\|/gm;

/** The EuropeanRemote README on GitHub: one Markdown table row per company. */
export const europeanRemote: Source = {
  name: "europeanremote",
  label: "EuropeanRemote",
  url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
  parse: (body) =>
    toCompanies(Array.from(body.matchAll(ROW), ([, name = "", link = ""]) => ({ name, link }))),
};
