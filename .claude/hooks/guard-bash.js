#!/usr/bin/env node
// PreToolUse hook for Bash. Blocks commands that only the user may run.
// Exit code 2 blocks the call and shows stderr to the agent.
// Plain JS on purpose: it must run on whatever Node the hook shell finds.
import { execFileSync } from "node:child_process";

// Wrappers that can stand in front of a command without changing what runs:
// a subshell or group opener, a quote, `VAR=value`, `env [-i] [-u NAME]`,
// `command`, `exec`, `time`, `nohup`, `sudo` and `bash|sh|zsh -c`.
const PREFIX =
  /^(?:[({!]\s*|["']|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+|env(?:\s+-u\s+\S+|\s+-\S+)*\s+|(?:command|exec|time|nohup|sudo)\s+|(?:ba|z)?sh\s+-c\s+)/;

// Global options that can sit between `git` or `npm` and the subcommand.
const GIT = String.raw`git(?:\s+-[Cc]\s+\S+|\s+--\S+)*\s+`;
const NPM = String.raw`npm(?:\s+-\S+)*\s+`;
const NODE = String.raw`node(?:\s+-\S+)*\s+\S*src\/cli\.ts\s+`;

function normalize(segment) {
  let part = segment.trim();
  for (let previous = ""; previous !== part;) {
    previous = part;
    part = part.replace(PREFIX, "").trim();
  }
  return part.replace(/["']/g, "");
}

function blockReason(cmd, dir) {
  // Check each shell segment on its own so "a && b", "a & b", "$(b)" or "`b`" cannot hide b.
  for (const raw of cmd.split(/[;&|\n`()]/)) {
    const part = normalize(raw);
    if (new RegExp(`^${GIT}push\\b`).test(part)) {
      if (/(^|\s)(-[a-zA-Z]*f[a-zA-Z]*|--force|--force-with-lease)(\s|=|$)/.test(part))
        return "force push is not allowed.";
      if (/\s\+\S/.test(part)) return "force push through a + refspec is not allowed.";
      if (/[\s:](main|master)(\s|$)/.test(part))
        return "pushing to main is not allowed; push a branch and open a PR.";
      if (currentBranch(dir) === "main" && !/\s(origin\s+)?[\w./-]+:/.test(part))
        return "you are on main; switch to a branch before pushing.";
    }
    if (new RegExp(`^${GIT}reset\\b.*--hard`).test(part)) return "git reset --hard is not allowed.";
    if (/^gh\s+pr\s+merge\b/.test(part)) return "only the user merges pull requests.";
    if (/^(npx\s+\S*)?openspec\s+instructions\s+apply\b/.test(part))
      return "changes are implemented only through /deliver <change>.";
    if (/^(npx\s+)?claude\b.*(\s-p\b|\s--print\b)/.test(part))
      return "calling claude -p directly costs tokens; use npm run scan:fixtures.";
    if (new RegExp(`^${NPM}(run|run-script|rum|urn)\\s+(scan|research)(\\s|$)`).test(part))
      return "live scan and research are user-only; use npm run scan:fixtures.";
    if (new RegExp(`^${NODE}(scan|research)\\b`).test(part) && !/--fixtures\b/.test(part))
      return "live scan and research are user-only; add --fixtures.";
  }
  return undefined;
}

// Any other exit code than 2 lets the command through, so a crash here fails closed.
let reason;
try {
  const input = JSON.parse(await readStdin());
  const command = String(input?.tool_input?.command ?? "");
  const cwd = String(input?.cwd ?? process.cwd());
  reason = blockReason(command, cwd);
} catch (error) {
  reason = `the guard itself failed (${String(error)}).`;
}
if (reason) {
  process.stderr.write(`Blocked by .claude/hooks/guard-bash.js: ${reason}\n`);
  process.exit(2);
}

function currentBranch(dir) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
}

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data || "{}";
}
