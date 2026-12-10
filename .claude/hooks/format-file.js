#!/usr/bin/env node
// PostToolUse hook for Edit and Write: formats the touched file with the project's Prettier.
// Never blocks: formatting problems surface in npm run check instead.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";

let data = "";
for await (const chunk of process.stdin) data += chunk;
const input = JSON.parse(data || "{}");
const file = input?.tool_input?.file_path;
const root = process.env.CLAUDE_PROJECT_DIR ?? input?.cwd ?? process.cwd();
const prettier = join(root, "node_modules", ".bin", "prettier");

const rel = typeof file === "string" ? relative(root, file) : "";
const insideProject = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);

if (insideProject && existsSync(prettier)) {
  try {
    execFileSync(prettier, ["--write", "--ignore-unknown", "--log-level", "silent", file], {
      cwd: root,
    });
  } catch {
    // Ignore: a file Prettier cannot parse is reported by the full check.
  }
}
