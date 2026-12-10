import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { loadWatchlist } from "../src/watchlist.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-sniffer-boi-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeWatchlist(content: string): string {
  const file = path.join(dir, "watchlist.json");
  fs.writeFileSync(file, content);
  return file;
}

test("a valid watchlist returns its entries", () => {
  const file = writeWatchlist(
    JSON.stringify([
      { name: "n8n", ats: "ashby", slug: "n8n" },
      { name: "Resend", ats: "ashby", slug: "resend" },
    ]),
  );

  assert.deepEqual(loadWatchlist(file), [
    { name: "n8n", ats: "ashby", slug: "n8n" },
    { name: "Resend", ats: "ashby", slug: "resend" },
  ]);
});

test("a missing file throws an error naming the file", () => {
  const file = path.join(dir, "watchlist.json");
  assert.throws(
    () => loadWatchlist(file),
    (error: Error) => error.message.startsWith(`Invalid watchlist ${file}: cannot read the file (`),
  );
});

test("invalid JSON throws an error naming the file", () => {
  const file = writeWatchlist("[{ name: n8n }");

  assert.throws(
    () => loadWatchlist(file),
    (error: Error) => {
      assert.match(error.message, /watchlist\.json/);
      assert.match(error.message, /not valid JSON/);
      return true;
    },
  );
});

test("a watchlist that is not an array throws", () => {
  const file = writeWatchlist(JSON.stringify({ name: "n8n", ats: "ashby", slug: "n8n" }));

  assert.throws(() => loadWatchlist(file), /must be a JSON array/);
});

test("an entry without a name throws naming the entry index", () => {
  const file = writeWatchlist(
    JSON.stringify([
      { name: "n8n", ats: "ashby", slug: "n8n" },
      { ats: "ashby", slug: "resend" },
    ]),
  );

  assert.throws(() => loadWatchlist(file), /entry 1: "name" must be a non-empty string/);
});

test("a slug of only dots throws naming the entry index", () => {
  for (const slug of [".", ".."]) {
    const file = writeWatchlist(
      JSON.stringify([
        { name: "n8n", ats: "ashby", slug: "n8n" },
        { name: "Bad", ats: "ashby", slug },
      ]),
    );

    assert.throws(() => loadWatchlist(file), /entry 1: "slug" must not be only dots/);
  }
});

test("an entry without a slug throws naming the entry index", () => {
  const file = writeWatchlist(JSON.stringify([{ name: "n8n", ats: "ashby", slug: "  " }]));

  assert.throws(() => loadWatchlist(file), /entry 0: "slug" must be a non-empty string/);
});

test("an entry with an unsupported ATS throws naming the entry index and the ATS", () => {
  const file = writeWatchlist(
    JSON.stringify([
      { name: "n8n", ats: "ashby", slug: "n8n" },
      { name: "Acme", ats: "ashby", slug: "acme" },
      { name: "Acme HR", ats: "smartrecruiters", slug: "acme" },
    ]),
  );

  assert.throws(
    () => loadWatchlist(file),
    /entry 2: unsupported ATS "smartrecruiters" \(supported: ashby, greenhouse, lever, workable\)/,
  );
});

test("greenhouse, lever and workable entries are accepted", () => {
  const entries = [
    { name: "GitLab", ats: "greenhouse", slug: "gitlab" },
    { name: "Spotify", ats: "lever", slug: "spotify" },
    { name: "Hugging Face", ats: "workable", slug: "huggingface" },
  ];

  assert.deepEqual(loadWatchlist(writeWatchlist(JSON.stringify(entries))), entries);
});

test("the same slug under lever and workable is valid", () => {
  const entries = [
    { name: "Acme", ats: "lever", slug: "acme" },
    { name: "Acme", ats: "workable", slug: "acme" },
  ];

  assert.deepEqual(loadWatchlist(writeWatchlist(JSON.stringify(entries))), entries);
});

test("an entry that is not an object throws naming the entry index", () => {
  const file = writeWatchlist(JSON.stringify(["n8n"]));

  assert.throws(() => loadWatchlist(file), /entry 0: must be an object/);
});

test("a duplicate (ats, slug) throws naming the entry index and the duplicate, ignoring slug case", () => {
  const file = writeWatchlist(
    JSON.stringify([
      { name: "n8n", ats: "ashby", slug: "n8n" },
      { name: "Resend", ats: "ashby", slug: "resend" },
      { name: "n8n again", ats: "ashby", slug: "N8N" },
    ]),
  );

  assert.throws(() => loadWatchlist(file), /entry 2: duplicate of entry 0 \(ashby, "N8N"\)/);
});
