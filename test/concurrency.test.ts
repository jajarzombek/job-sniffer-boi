import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mapLimit } from "../src/concurrency.ts";

/** A promise with its resolve and reject exposed, so a test decides when each call ends. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The item at `index`, which the test knows is there. */
function nth<T>(list: readonly T[], index: number): T {
  const item = list[index];
  assert.ok(item !== undefined, `no item at ${String(index)}`);
  return item;
}

/** Lets every pending promise callback run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("mapLimit", () => {
  test("returns results in input order, whatever order the calls end in", async () => {
    const calls = [0, 1, 2, 3].map(() => deferred<string>());
    const result = mapLimit(["a", "b", "c", "d"], 4, (item, index) =>
      nth(calls, index).promise.then((suffix) => item + suffix),
    );

    for (const index of [3, 1, 0, 2]) {
      nth(calls, index).resolve(String(index));
      await settle();
    }

    assert.deepEqual(await result, ["a0", "b1", "c2", "d3"]);
  });

  test("never has more than limit calls in flight, and starts them in input order", async () => {
    const calls: { index: number; done: ReturnType<typeof deferred<number>> }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const result = mapLimit([0, 1, 2, 3, 4, 5, 6], 3, async (item, index) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const done = deferred<number>();
      calls.push({ index, done });
      const value = await done.promise;
      inFlight--;
      return value * item;
    });

    assert.deepEqual(
      calls.map((call) => call.index),
      [0, 1, 2],
    );
    for (let ended = 0; ended < 7; ended++) {
      nth(calls, ended).done.resolve(2);
      await settle();
    }

    assert.deepEqual(await result, [0, 2, 4, 6, 8, 10, 12]);
    assert.deepEqual(
      calls.map((call) => call.index),
      [0, 1, 2, 3, 4, 5, 6],
    );
    assert.equal(maxInFlight, 3);
  });

  test("an empty list calls nothing", async () => {
    let called = false;
    const result = await mapLimit([], 4, () => {
      called = true;
      return Promise.resolve(1);
    });
    assert.deepEqual(result, []);
    assert.equal(called, false);
  });

  test("a rejection starts no further call, waits for the calls in flight and rejects with that error", async () => {
    const calls = [0, 1].map(() => deferred<number>());
    const started: number[] = [];
    let secondEnded = false;
    const result = mapLimit([0, 1, 2, 3], 2, async (_item, index) => {
      started.push(index);
      const value = await nth(calls, index).promise;
      if (index === 1) secondEnded = true;
      return value;
    });
    let rejected: unknown;
    const outcome = result.catch((error: unknown) => {
      rejected = error;
    });

    const boom = new Error("boom");
    nth(calls, 0).reject(boom);
    await settle();
    assert.equal(rejected, undefined, "still waiting for the call in flight");
    nth(calls, 1).resolve(1);
    await outcome;

    assert.equal(rejected, boom);
    assert.equal(secondEnded, true);
    assert.deepEqual(started, [0, 1]);
  });

  test("a limit below 1 or not a whole number is a programming error", async () => {
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await assert.rejects(() => mapLimit([1], limit, () => Promise.resolve(1)), RangeError);
    }
  });
});
