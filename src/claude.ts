import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface RunClaudeOptions<T> {
  model: string;
  /** Allowed tools; empty means none. Bash, Write and Edit are never allowed. */
  tools: string[];
  /** Validates the parsed JSON answer; throws when it does not match. */
  parse: (value: unknown) => T;
  /** Time limit for this call; 120 s when absent. */
  timeoutMs?: number;
}

/** Every `claude -p` call goes through a function of this shape, so tests can replace it. */
export type RunClaude = <T>(prompt: string, options: RunClaudeOptions<T>) => Promise<T>;

/** Spawn error, non-zero exit, timeout, invalid JSON or a `parse` rejection. */
export class ClaudeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ClaudeError";
  }
}

/** How many `claude -p` calls a scan runs at once (verification, scoring); research runs one at a time. */
export const CLAUDE_CONCURRENCY = 4;

/** The only tools a prompt may allow; scoring allows none. */
const ALLOWED_TOOLS = ["WebSearch", "WebFetch"];
const TIMEOUT_MS = 120_000;

/**
 * The `claude` arguments for one headless call; the prompt goes on stdin. MCP servers and local
 * settings are shut out so they cannot add tools, and only allow-listed tools are accepted.
 * `--tools` defines which tools exist; `--allowedTools` lets them run without a permission
 * prompt, which `-p` cannot answer (with no settings there are no allow rules).
 */
export function claudeArgs(model: string, tools: string[]): string[] {
  const refused = tools.filter((tool) => !ALLOWED_TOOLS.includes(tool));
  if (refused.length > 0) {
    throw new ClaudeError(`Tool not allowed: ${refused.map((t) => JSON.stringify(t)).join(", ")}`);
  }
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "json",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--tools",
    tools.join(","),
    ...(tools.length > 0 ? ["--allowedTools", tools.join(",")] : []),
  ];
}

/**
 * The JSON object `text` starts with (after whitespace), up to its matching `}` with braces
 * inside strings skipped, or null when the text does not start with `{` or the object never
 * closes. What follows the object is ignored; prose before it is not. One linear pass, no regex.
 */
function leadingObject(text: string): string | null {
  const start = text.length - text.trimStart().length;
  if (text[start] !== "{") return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * The JSON in `text`: the whole text, else the object it starts with, so a commentary line a
 * model adds after its JSON is ignored. Throws the whole text's parse error when neither parses.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const object = leadingObject(text);
    if (object !== null) {
      try {
        return JSON.parse(object);
      } catch {
        // Not JSON either; report the whole text's error.
      }
    }
    throw new ClaudeError(`Answer is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/** Parses the answer (a fenced block wins over the rest of the text) and validates it. */
function parseAnswer<T>(text: string, parse: (value: unknown) => T): T {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text);
  const value = parseJson(fenced?.[1] ?? text);
  try {
    return parse(value);
  } catch (error) {
    throw new ClaudeError(`Answer does not match the schema: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

const MAX_DETAIL = 500;

/**
 * The first candidate with text, as one line of at most 500 characters, or `(no output)`, so CLI
 * output cannot flood the terminal. Callers still pass error messages through `printable`.
 */
function oneLine(...candidates: string[]): string {
  const detail = candidates
    .map((text) => text.replace(/\s+/g, " ").trim())
    .find((text) => text !== "");
  if (detail === undefined) return "(no output)";
  // Code points, so the cut never splits a surrogate pair.
  const chars = Array.from(detail);
  return chars.length > MAX_DETAIL ? `${chars.slice(0, MAX_DETAIL - 1).join("")}…` : detail;
}

/** Reads the CLI's `--output-format json` envelope and parses the `result` text. */
export function parseClaudeOutput<T>(stdout: string, parse: (value: unknown) => T): T {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch (error) {
    throw new ClaudeError("claude -p output is not JSON", { cause: error });
  }
  if (typeof envelope !== "object" || envelope === null) {
    throw new ClaudeError("claude -p output is not a JSON object");
  }
  const { is_error: isError, result } = envelope as Record<string, unknown>;
  if (isError === true) {
    const detail = oneLine(typeof result === "string" ? result : "");
    throw new ClaudeError(`claude -p reported an error: ${detail}`);
  }
  if (typeof result !== "string") throw new ClaudeError("claude -p output has no result text");
  return parseAnswer(result, parse);
}

/**
 * The detail for a non-zero exit: the `result` of a JSON envelope on stdout (where the CLI writes
 * its errors with `--output-format json`), else stderr, else the envelope's `subtype` and
 * `errors` (error subtypes carry no `result`), else stdout. The prompt is never part of it.
 */
function exitDetail(stdout: string, stderr: string): string {
  let result = "";
  let summary = "";
  try {
    const envelope: unknown = JSON.parse(stdout);
    if (typeof envelope === "object" && envelope !== null) {
      const fields = envelope as Record<string, unknown>;
      if (typeof fields.result === "string") result = fields.result;
      const errors =
        Array.isArray(fields.errors) && fields.errors.every((e) => typeof e === "string")
          ? fields.errors.join("; ")
          : "";
      const subtype = typeof fields.subtype === "string" ? fields.subtype : "";
      summary = [subtype, errors].filter((part) => part !== "").join(": ");
    }
  } catch {
    // Not an envelope; fall back to the raw streams.
  }
  return oneLine(result, stderr, summary, stdout);
}

/**
 * The live `runClaude`: spawns `claude -p` with the prompt on stdin, in a fresh empty temporary
 * directory removed afterwards, so no repo path, git state or CLAUDE.md enters a conversation
 * that reads untrusted pages. The third argument exists for tests only: `command` runs a stand-in
 * script and `tempPrefix` names the temporary directory, so a test can find its own; nothing
 * else sets them.
 */
export function runClaude<T>(
  prompt: string,
  { model, tools, parse, timeoutMs = TIMEOUT_MS }: RunClaudeOptions<T>,
  {
    command = ["claude"],
    tempPrefix = "job-sniffer-boi-claude-",
  }: { command?: string[]; tempPrefix?: string } = {},
): Promise<T> {
  const [executable = "claude", ...prefixArgs] = command;
  const args = [...prefixArgs, ...claudeArgs(model, tools)];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  const removeCwd = () => {
    fs.rmSync(cwd, { recursive: true, force: true });
  };
  return new Promise<T>((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.stdin.on("error", () => {
      // The child exited early; the close handler reports it.
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new ClaudeError(`Cannot run ${executable}: ${error.message}`, { cause: error }));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new ClaudeError(`claude -p timed out after ${String(timeoutMs)} ms`));
      } else if (code !== 0) {
        reject(
          new ClaudeError(
            `claude -p exited with code ${String(code)}: ${exitDetail(stdout, stderr)}`,
          ),
        );
      } else {
        try {
          resolve(parseClaudeOutput(stdout, parse));
        } catch (error) {
          reject(error instanceof Error ? error : new ClaudeError(String(error)));
        }
      }
    });
    child.stdin.end(prompt);
  }).finally(removeCwd);
}

/**
 * A `runClaude` that answers from `<dir>/<kind>/<key>.json`, keyed by the prompt's
 * `Recording: <kind>/<key>` line. A missing recording throws `ClaudeError`.
 */
export function createFixtureRunClaude(dir: string): RunClaude {
  return <T>(prompt: string, { parse }: RunClaudeOptions<T>): Promise<T> => {
    // The last line wins: the prompt template puts it after the untrusted offer text.
    const match = [...prompt.matchAll(/^Recording: ([a-z]+)\/([A-Za-z0-9._-]+)$/gm)].at(-1);
    const [, kind, key] = match ?? [];
    if (kind === undefined || key === undefined) {
      return Promise.reject(new ClaudeError("Prompt has no Recording line"));
    }
    const file = path.join(dir, kind, `${key}.json`);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      return Promise.reject(new ClaudeError(`No recording for ${kind}/${key}`, { cause: error }));
    }
    try {
      return Promise.resolve(parseAnswer(text, parse));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new ClaudeError(String(error)));
    }
  };
}
