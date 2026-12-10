import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOOK = join(import.meta.dirname, "..", ".claude", "hooks", "guard-bash.js");

// A directory outside any git repository, so the "you are on main" rule never applies.
const dir = mkdtempSync(join(tmpdir(), "guard-bash-"));
process.on("exit", () => {
  rmSync(dir, { recursive: true, force: true });
});

function exitCode(command: string): number | null {
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_input: { command }, cwd: dir }),
    encoding: "utf8",
  });
  return run.status;
}

const blocked = [
  "npm run scan",
  "npm run research",
  "npm run research -- --limit 1",
  "JOB_SNIFFER_DATA_DIR=/tmp/x npm run research",
  'A="x y" B=2 npm run scan',
  "env PORT=0 npm run scan",
  "env -u FOO npm run research",
  "(npm run scan)",
  "{ npm run scan; }",
  "echo $(npm run research)",
  "echo `npm run scan`",
  "npm run scan & sleep 1",
  "command npm run research",
  "bash -c 'npm run research'",
  'sh -c "npm run scan"',
  "npm run-script scan",
  "npm --silent run research",
  "node src/cli.ts scan",
  "node src/cli.ts research",
  "node --no-warnings src/cli.ts research",
  "node ./src/cli.ts scan --limit 1",
  "npx claude -p hi",
  "claude --print hi",
  "git push --force",
  "git push -f origin feat",
  "git push -uf origin feat",
  "git push --force-with-lease=feat origin feat",
  "git push origin +feat:feat",
  "git push origin +feat",
  "git -C . push --force",
  "git -c core.x=y push origin main",
  "git push origin main",
  "git push origin feat:main",
  "git reset --hard",
  "git -C . reset --hard HEAD~1",
  "gh pr merge 3",
  "openspec instructions apply x",
];

const allowed = [
  "npm run scan:fixtures",
  "npm run research:fixtures",
  "JOB_SNIFFER_DATA_DIR=/tmp/x npm run research:fixtures",
  "node src/cli.ts scan --fixtures",
  "node src/cli.ts research --fixtures",
  "npm run check",
  "npm test",
  "git push origin feat",
  "git push -u origin chore/scrub",
  "git push --follow-tags origin feat",
  "git reset --soft HEAD~1",
  "git status",
  "echo scan research",
];

test("blocks when the hook input is not JSON, since any other exit code lets the command run", () => {
  const run = spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8" });
  assert.equal(run.status, 2);
});

for (const command of blocked) {
  test(`blocks: ${command}`, () => {
    assert.equal(exitCode(command), 2);
  });
}

for (const command of allowed) {
  test(`allows: ${command}`, () => {
    assert.equal(exitCode(command), 0);
  });
}
