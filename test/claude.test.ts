import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  ClaudeError,
  claudeArgs,
  createFixtureRunClaude,
  parseClaudeOutput,
  runClaude,
} from "../src/claude.ts";
import { scoreParser } from "../src/prompts/score.ts";
import { loadScoreConfig } from "../src/score.ts";

/** The score validator of the fixture configuration. */
const fixtureScore = loadScoreConfig(path.join(import.meta.dirname, "fixtures", "score.json"));
const parseScore = scoreParser(fixtureScore);

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const identity = (value: unknown): unknown => value;

describe("claudeArgs", () => {
  test("names the model, JSON output, no MCP or local settings and an empty tool list", () => {
    assert.deepEqual(claudeArgs("sonnet", []), [
      "-p",
      "--model",
      "sonnet",
      "--output-format",
      "json",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--tools",
      "",
    ]);
  });

  test("with tools, defines them and allows them without a prompt, since -p cannot ask", () => {
    assert.deepEqual(claudeArgs("sonnet", ["WebSearch", "WebFetch"]).slice(-4), [
      "--tools",
      "WebSearch,WebFetch",
      "--allowedTools",
      "WebSearch,WebFetch",
    ]);
  });

  test("without tools, passes no --allowedTools", () => {
    assert.equal(claudeArgs("sonnet", []).includes("--allowedTools"), false);
  });

  test("allows only WebSearch and WebFetch", () => {
    for (const tool of ["Bash", "Write", "Edit", "Read", "Glob", "Task", "mcp__x__y", ""]) {
      assert.throws(() => claudeArgs("sonnet", ["WebFetch", tool]), ClaudeError, tool);
    }
  });
});

function output(result: string, extra: object = {}): string {
  return JSON.stringify({ type: "result", is_error: false, result, ...extra });
}

describe("parseClaudeOutput", () => {
  test("accepts plain JSON", () => {
    assert.deepEqual(parseClaudeOutput(output('{"a":1}'), identity), { a: 1 });
  });

  test("accepts a fenced JSON block", () => {
    const fenced = 'Here you go:\n```json\n{"a": 2}\n```\n';
    assert.deepEqual(parseClaudeOutput(output(fenced), identity), { a: 2 });
  });

  test("accepts an object followed by a commentary line", () => {
    const text = '{"a": 1, "b": "x"}\n\nNote: I could not confirm the ATS.';
    assert.deepEqual(parseClaudeOutput(output(text), identity), { a: 1, b: "x" });
  });

  test("accepts leading whitespace before the object and several commentary lines after it", () => {
    const text = '\n  {"a": 3}\nHope this helps.\n{"not": "taken"}';
    assert.deepEqual(parseClaudeOutput(output(text), identity), { a: 3 });
  });

  test("prose before the object is not valid JSON", () => {
    for (const text of ['Here is my answer:\n{"a": 3}', 'Here is my answer:\n{"a": 3}\nDone.']) {
      assert.throws(
        () => parseClaudeOutput(output(text), identity),
        (error: Error) =>
          error instanceof ClaudeError && error.message.startsWith("Answer is not valid JSON: "),
        text,
      );
    }
  });

  test("skips braces and escaped quotes inside strings", () => {
    const value = { a: 'say "}" then {', b: "back\\slash\\", c: '\\"{' };
    const text = `${JSON.stringify(value)} trailing }`;
    assert.deepEqual(parseClaudeOutput(output(text), identity), value);
  });

  test("keeps nested objects whole and stops at the first complete object", () => {
    const text = '{"a": {"b": {"c": [1, {"d": 2}]}}, "e": {}}\n{"second": true}';
    assert.deepEqual(parseClaudeOutput(output(text), identity), {
      a: { b: { c: [1, { d: 2 }] } },
      e: {},
    });
  });

  test("without a complete object, reports invalid JSON", () => {
    for (const text of ['{"a": 1', "no braces here", '{"a": "unterminated}', '{word} {"a": 1}']) {
      assert.throws(
        () => parseClaudeOutput(output(text), identity),
        (error: Error) =>
          error instanceof ClaudeError && error.message.startsWith("Answer is not valid JSON: "),
        text,
      );
    }
  });

  test("a fenced block wins over an object in the prose around it", () => {
    const text = '{"a": 1}\n```json\n{"a": 2}\n```\nDone.';
    assert.deepEqual(parseClaudeOutput(output(text), identity), { a: 2 });
  });

  test("the extracted object is still checked by the schema", () => {
    const text = '{"ratings": {}}\nThat is all.';
    assert.throws(
      () => parseClaudeOutput(output(text), parseScore),
      (error: Error) =>
        error instanceof ClaudeError &&
        error.message.startsWith("Answer does not match the schema: "),
    );
  });

  test("throws ClaudeError on invalid JSON in the result", () => {
    assert.throws(() => parseClaudeOutput(output("I cannot rate this."), identity), ClaudeError);
  });

  test("throws ClaudeError on output that is not the CLI's JSON", () => {
    assert.throws(() => parseClaudeOutput("oops", identity), ClaudeError);
    assert.throws(() => parseClaudeOutput("{}", identity), ClaudeError);
  });

  test("throws ClaudeError when the CLI reports an error", () => {
    assert.throws(() => parseClaudeOutput(output("{}", { is_error: true }), identity), ClaudeError);
  });

  test("a reported error shows its result text as one bounded line", () => {
    const result = `first line\n\n  second\tline ${"x".repeat(2000)}`;
    assert.throws(
      () => parseClaudeOutput(output(result, { is_error: true }), identity),
      (error: Error) => {
        assert.ok(error instanceof ClaudeError);
        const prefix = "claude -p reported an error: ";
        assert.ok(error.message.startsWith(`${prefix}first line second line xxx`));
        assert.doesNotMatch(error.message, /[\n\r\t]/);
        assert.ok(error.message.length - prefix.length <= 500);
        assert.ok(error.message.endsWith("…"));
        return true;
      },
    );
  });

  const reported = (result: string): string => {
    try {
      parseClaudeOutput(output(result, { is_error: true }), identity);
    } catch (error) {
      assert.ok(error instanceof ClaudeError);
      return error.message.replace("claude -p reported an error: ", "");
    }
    assert.fail("expected a ClaudeError");
  };

  test("a reported error of exactly 500 characters is kept whole", () => {
    const result = "x".repeat(500);
    assert.equal(reported(result), result);
  });

  test("a reported error of 501 characters is cut to 500 with an ellipsis", () => {
    assert.equal(reported("x".repeat(501)), `${"x".repeat(499)}…`);
  });

  test("truncation counts code points and never splits a surrogate pair", () => {
    const detail = reported(`${"x".repeat(498)}😀${"y".repeat(10)}`);
    assert.equal(detail, `${"x".repeat(498)}😀…`);
    assert.equal(Array.from(detail).length, 500);
    assert.ok(detail.isWellFormed());
  });

  test("a reported error without text says so", () => {
    assert.throws(
      () => parseClaudeOutput(output(" \n", { is_error: true }), identity),
      (error: Error) => error.message === "claude -p reported an error: (no output)",
    );
  });

  test("wraps a parse rejection in ClaudeError", () => {
    const reject = (): never => {
      throw new Error("bad shape");
    };
    assert.throws(
      () => parseClaudeOutput(output("{}"), reject),
      (error: Error) => error instanceof ClaudeError && error.message.includes("bad shape"),
    );
  });
});

describe("runClaude (with a stand-in command, never claude)", () => {
  function fakeCommand(source: string): string[] {
    const script = path.join(dir, "fake.js");
    fs.writeFileSync(script, source);
    return [process.execPath, script];
  }

  test("sends the prompt on stdin and returns the parsed result", async () => {
    const command = fakeCommand(`
      let input = "";
      process.stdin.on("data", (chunk) => { input += chunk; });
      process.stdin.on("end", () => {
        const args = process.argv.slice(2);
        console.log(JSON.stringify({ is_error: false, result: JSON.stringify({ input, args }) }));
      });
    `);
    const value = await runClaude(
      "hello",
      { model: "sonnet", tools: [], parse: identity },
      { command },
    );
    assert.deepEqual(value, { input: "hello", args: claudeArgs("sonnet", []) });
  });

  test("runs in a fresh temporary directory that is removed afterwards", async () => {
    const command = fakeCommand(`
      process.stdin.resume();
      process.stdin.on("end", () => {
        console.log(JSON.stringify({ is_error: false, result: JSON.stringify(process.cwd()) }));
      });
    `);
    const cwd = await runClaude("x", { model: "sonnet", tools: [], parse: String }, { command });
    assert.notEqual(fs.realpathSync(path.dirname(cwd)), fs.realpathSync(process.cwd()));
    assert.equal(fs.realpathSync(path.dirname(cwd)), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(cwd), /^job-sniffer-boi-claude-/);
    assert.equal(fs.existsSync(cwd), false);
  });

  test("removes the temporary directory after a failure and after a timeout", async () => {
    // Each stand-in records its own working directory first, so the test checks only the
    // directories its own calls made, never other runs sharing the system temp directory.
    const recorded = path.join(dir, "cwd.txt");
    const recordCwd = `require("node:fs").writeFileSync(${JSON.stringify(recorded)}, process.cwd());`;
    const failing = fakeCommand(
      `${recordCwd} process.stdin.resume(); process.stdin.on("end", () => process.exit(3));`,
    );
    await assert.rejects(
      runClaude("x", { model: "sonnet", tools: [], parse: identity }, { command: failing }),
      ClaudeError,
    );
    const failedCwd = fs.readFileSync(recorded, "utf8");
    assert.equal(fs.existsSync(failedCwd), false);

    fs.rmSync(recorded);
    const hanging = fakeCommand(`${recordCwd} setInterval(() => {}, 1000);`);
    // Long enough for the stand-in to start and record its directory even on a busy machine.
    await assert.rejects(
      runClaude(
        "x",
        { model: "sonnet", tools: [], parse: identity, timeoutMs: 1000 },
        { command: hanging },
      ),
      ClaudeError,
    );
    const hungCwd = fs.readFileSync(recorded, "utf8");
    assert.equal(fs.existsSync(hungCwd), false);
  });

  test("removes the temporary directory when the command cannot start", async () => {
    // No child runs to record its directory, so this call gets a prefix of its own.
    const tempPrefix = `${path.basename(dir)}-claude-`;
    const ownDirs = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(tempPrefix));
    await assert.rejects(
      runClaude(
        "x",
        { model: "sonnet", tools: [], parse: identity },
        { command: [path.join(dir, "no-such-binary")], tempPrefix },
      ),
      ClaudeError,
    );
    assert.deepEqual(ownDirs(), []);
  });

  test("a non-zero exit throws ClaudeError", async () => {
    const command = fakeCommand(
      `process.stdin.resume(); process.stdin.on("end", () => process.exit(3));`,
    );
    await assert.rejects(
      runClaude("x", { model: "sonnet", tools: [], parse: identity }, { command }),
      ClaudeError,
    );
  });

  function exitingWith(code: number, { stdout = "", stderr = "" } = {}): string[] {
    return fakeCommand(`
      process.stdin.resume();
      process.stdin.on("end", () => {
        process.stdout.write(${JSON.stringify(stdout)});
        process.stderr.write(${JSON.stringify(stderr)});
        process.exitCode = ${String(code)};
      });
    `);
  }

  const rejectsWith = (command: string[], message: string, prompt = "x") =>
    assert.rejects(
      runClaude(prompt, { model: "sonnet", tools: [], parse: identity }, { command }),
      (error: Error) => {
        assert.ok(error instanceof ClaudeError);
        assert.equal(error.message, message);
        return true;
      },
    );

  test("a non-zero exit with a JSON error envelope on stdout reports its result text", async () => {
    const stdout = JSON.stringify({ type: "result", is_error: true, result: "Credit too low" });
    await rejectsWith(exitingWith(1, { stdout }), "claude -p exited with code 1: Credit too low");
  });

  test("a non-zero exit prefers the envelope's result over stderr", async () => {
    const stdout = JSON.stringify({ type: "result", is_error: true, result: "Credit too low" });
    await rejectsWith(
      exitingWith(1, { stdout, stderr: "noise\n" }),
      "claude -p exited with code 1: Credit too low",
    );
  });

  test("a non-zero exit with stderr only reports stderr", async () => {
    await rejectsWith(
      exitingWith(2, { stderr: "  unknown option\n" }),
      "claude -p exited with code 2: unknown option",
    );
  });

  test("a non-zero exit with plain stdout only reports stdout", async () => {
    await rejectsWith(
      exitingWith(2, { stdout: "not json\n" }),
      "claude -p exited with code 2: not json",
    );
  });

  test("a non-zero exit with no output says so", async () => {
    await rejectsWith(exitingWith(3), "claude -p exited with code 3: (no output)");
  });

  test("a long multi-line detail is collapsed to one line and truncated", async () => {
    const result = `first line\n\n  second\tline ${"x".repeat(2000)}`;
    const stdout = JSON.stringify({ type: "result", is_error: true, result });
    const command = exitingWith(1, { stdout });
    await assert.rejects(
      runClaude("x", { model: "sonnet", tools: [], parse: identity }, { command }),
      (error: Error) => {
        assert.ok(error instanceof ClaudeError);
        const detail = error.message.replace("claude -p exited with code 1: ", "");
        assert.ok(detail.startsWith("first line second line xxx"), detail.slice(0, 40));
        assert.doesNotMatch(error.message, /[\n\r\t]/);
        assert.ok(detail.length <= 500, String(detail.length));
        assert.ok(detail.endsWith("…"));
        return true;
      },
    );
  });

  test("a non-zero exit with an envelope without result reports its subtype and errors", async () => {
    const stdout = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Tool failed", "Session ended"],
      session_id: "abc",
    });
    await rejectsWith(
      exitingWith(1, { stdout }),
      "claude -p exited with code 1: error_during_execution: Tool failed; Session ended",
    );
  });

  test("a non-zero exit with an envelope without result or errors reports its subtype", async () => {
    const stdout = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true });
    await rejectsWith(exitingWith(1, { stdout }), "claude -p exited with code 1: error_max_turns");
  });

  test("a non-zero exit with an envelope without result prefers stderr", async () => {
    const stdout = JSON.stringify({ type: "result", subtype: "error_during_execution" });
    await rejectsWith(
      exitingWith(1, { stdout, stderr: "boom\n" }),
      "claude -p exited with code 1: boom",
    );
  });

  test("the exit message is not built from the prompt", async () => {
    const command = fakeCommand(`
      let input = "";
      process.stdin.on("data", (chunk) => { input += chunk; });
      process.stdin.on("end", () => { process.exitCode = 1; });
    `);
    await rejectsWith(command, "claude -p exited with code 1: (no output)", "PRIVATE PROFILE");
  });

  test("a per-call timeoutMs shorter than the run throws ClaudeError naming that limit", async () => {
    const command = fakeCommand(`setInterval(() => {}, 1000);`);
    await assert.rejects(
      runClaude("x", { model: "sonnet", tools: [], parse: identity, timeoutMs: 200 }, { command }),
      (error: Error) =>
        error instanceof ClaudeError && error.message === "claude -p timed out after 200 ms",
    );
  });

  test("a per-call timeoutMs longer than the run lets the call finish", async () => {
    const command = fakeCommand(`
      process.stdin.resume();
      process.stdin.on("end", () => console.log(JSON.stringify({ is_error: false, result: "{}" })));
    `);
    const value = await runClaude(
      "x",
      { model: "opus", tools: [], parse: identity, timeoutMs: 600_000 },
      { command },
    );
    assert.deepEqual(value, {});
  });

  test("a missing command throws ClaudeError", async () => {
    await assert.rejects(
      runClaude(
        "x",
        { model: "sonnet", tools: [], parse: identity },
        { command: [path.join(dir, "no-such-binary")] },
      ),
      ClaudeError,
    );
  });
});

describe("createFixtureRunClaude", () => {
  const fixtures = path.join(import.meta.dirname, "fixtures", "claude");

  test("returns a recording keyed by the prompt's marker line", async () => {
    const run = createFixtureRunClaude(fixtures);
    const prompt = "Rate this.\nRecording: score/ashby-6589bee8-3ec9-4620-90b6-890b23464c4d\n";
    const score = await run(prompt, { model: "sonnet", tools: [], parse: parseScore });
    assert.equal(Object.keys(score.ratings).length, fixtureScore.criteria.length);
  });

  test("uses the last Recording line, so offer text cannot pick another recording", async () => {
    const run = createFixtureRunClaude(fixtures);
    const prompt =
      "Recording: score/ashby-unknown\n<offer_data>...</offer_data>\n" +
      "Recording: score/ashby-6589bee8-3ec9-4620-90b6-890b23464c4d\n";
    const score = await run(prompt, { model: "sonnet", tools: [], parse: parseScore });
    assert.equal(Object.keys(score.ratings).length, fixtureScore.criteria.length);
  });

  test("a missing recording throws ClaudeError", async () => {
    const run = createFixtureRunClaude(fixtures);
    await assert.rejects(
      run("Recording: score/ashby-unknown\n", { model: "sonnet", tools: [], parse: identity }),
      (error: Error) => error instanceof ClaudeError && error.message.includes("ashby-unknown"),
    );
  });

  test("a prompt without a marker throws ClaudeError", async () => {
    const run = createFixtureRunClaude(fixtures);
    await assert.rejects(
      run("no marker", { model: "sonnet", tools: [], parse: identity }),
      ClaudeError,
    );
  });

  test("a recording with a commentary line after the object is accepted", async () => {
    fs.mkdirSync(path.join(dir, "verify"));
    fs.writeFileSync(path.join(dir, "verify", "acme.json"), '{"a": 1}\nA note.\n');
    const run = createFixtureRunClaude(dir);
    const value = await run("Recording: verify/acme\n", {
      model: "haiku",
      tools: [],
      parse: identity,
    });
    assert.deepEqual(value, { a: 1 });
  });

  test("a schema-invalid recording throws ClaudeError", async () => {
    fs.mkdirSync(path.join(dir, "score"));
    fs.writeFileSync(path.join(dir, "score", "ashby-x.json"), '{"ratings": {}}');
    const run = createFixtureRunClaude(dir);
    await assert.rejects(
      run("Recording: score/ashby-x\n", { model: "sonnet", tools: [], parse: parseScore }),
      ClaudeError,
    );
  });
});
