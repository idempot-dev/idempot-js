import { inspect } from "node:util";
import sinon from "sinon";
import { test } from "tap";
import {
  IdempotencyClaimLostError,
  IdempotencyKeyExistsError,
  withResilience
} from "@idempot/core";

/** Await a promise while keeping its rejection handled for the test. */
function wrappedCatch(promise) {
  return promise.catch((error) => {
    throw error;
  });
}

/** Fakes the timers until the test ends. */
function fakeClock(t) {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.teardown(() => clock.restore());
  return clock;
}

/**
 * Fires one timer at a time and stops when the call settles, so that the test
 * sees the state at that moment.
 */
async function settle(clock, call) {
  let settled = false;
  const stop = () => {
    settled = true;
  };
  call.then(stop, stop);
  await clock.tickAsync(0);
  while (!settled && clock.countTimers() > 0) {
    await clock.nextAsync();
  }
  return call;
}

test("withResilience - wraps store operations", async (t) => {
  let lookupCalled = false;
  let startProcessingCalled = false;
  let completeCalled = false;
  const mockStore = {
    lookup: async () => {
      lookupCalled = true;
      return { byKey: null, byFingerprint: null };
    },
    startProcessing: async () => {
      startProcessingCalled = true;
    },
    complete: async () => {
      completeCalled = true;
    }
  };

  const { store } = withResilience(mockStore);
  await store.lookup("key", "fp");
  await store.startProcessing("key", "fp", 60000);
  await store.complete("key", { status: 200, headers: {}, body: "" });

  t.ok(lookupCalled, "should call original store lookup");
  t.ok(startProcessingCalled, "should call original store startProcessing");
  t.ok(completeCalled, "should call original store complete");
});

test("withResilience - retries on failure", async (t) => {
  const clock = fakeClock(t);
  let attempts = 0;
  const flakyStore = {
    lookup: async () => {
      attempts++;
      if (attempts < 3) {
        throw new Error("Temporary failure");
      }
      return { byKey: null, byFingerprint: null };
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store } = withResilience(flakyStore, { maxRetries: 3 });
  await settle(clock, store.lookup("key", "fp"));

  t.equal(attempts, 3, "should retry until success");
});

test("withResilience - throws after max retries", async (t) => {
  const clock = fakeClock(t);
  let attempts = 0;
  const alwaysFailingStore = {
    lookup: async () => {
      attempts++;
      throw new Error("Permanent failure");
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store } = withResilience(alwaysFailingStore, { maxRetries: 3 });

  try {
    await settle(clock, store.lookup("key", "fp"));
    t.fail("should have thrown");
  } catch (error) {
    t.equal(attempts, 3, "should have retried 3 times");
    t.equal(error.message, "Permanent failure", "should throw original error");
  }
});

test("withResilience - maxRetries counts lookup attempts", async (t) => {
  const storeError = new Error("Store failure");

  for (const { maxRetries, expectedCalls, expectedError } of [
    { maxRetries: 0, expectedCalls: 1, expectedError: storeError },
    { maxRetries: 1, expectedCalls: 1, expectedError: storeError },
    { maxRetries: 2, expectedCalls: 2, expectedError: storeError }
  ]) {
    let calls = 0;
    const failingStore = {
      lookup: async () => {
        calls++;
        throw storeError;
      },
      startProcessing: async () => {},
      complete: async () => {}
    };

    const { store } = withResilience(failingStore, {
      maxRetries,
      retryDelayMs: 1
    });
    const outcome = await store.lookup("key", "fp").then(
      () => ({ rejected: false }),
      (error) => ({ rejected: true, error })
    );

    t.ok(outcome.rejected, `maxRetries: ${maxRetries} should reject`);
    t.equal(outcome.error, expectedError, `maxRetries: ${maxRetries} error`);
    t.equal(calls, expectedCalls, `maxRetries: ${maxRetries} store calls`);
  }
});

test("withResilience - maxRetries: 0 with a healthy store", async (t) => {
  let calls = 0;
  const healthyStore = {
    lookup: async () => {
      calls++;
      return { byKey: null, byFingerprint: null };
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store } = withResilience(healthyStore, { maxRetries: 0 });
  const outcome = await store.lookup("key", "fp").then(
    (result) => ({ result }),
    (error) => ({ error })
  );

  t.strictSame(
    outcome,
    { result: { byKey: null, byFingerprint: null } },
    "lookup outcome"
  );
  t.equal(calls, 1, "store calls");
});

test("withResilience - waits retryDelayMs only between attempts", async (t) => {
  const clock = fakeClock(t);
  let calls = 0;
  const failingStore = {
    lookup: async () => {
      calls++;
      throw new Error("Store failure");
    },
    startProcessing: async () => {},
    complete: async () => {}
  };
  // The delay is longer than the timeout, so a wait shows as a timeout error.
  const delays = { retryDelayMs: 200, timeoutMs: 50 };

  const single = withResilience(failingStore, { ...delays, maxRetries: 1 });
  await settle(
    clock,
    t.rejects(
      single.store.lookup("key", "fp"),
      { message: "Store failure" },
      "should not wait after the last attempt"
    )
  );

  calls = 0;
  const double = withResilience(failingStore, { ...delays, maxRetries: 2 });
  await settle(
    clock,
    t.rejects(
      double.store.lookup("key", "fp"),
      { message: /Timed out/ },
      "should wait before the second attempt"
    )
  );
  t.equal(calls, 1, "second attempt should not start before the delay ends");
});

for (const { name, failAfterMs, retryDelayMs } of [
  {
    name: "during an attempt",
    failAfterMs: 100,
    retryDelayMs: 1
  },
  {
    name: "during the delay between two attempts",
    failAfterMs: 0,
    retryDelayMs: 100
  }
]) {
  test(`withResilience - no store calls after a timeout ${name}`, async (t) => {
    const clock = fakeClock(t);
    let calls = 0;
    const failingStore = {
      lookup: async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, failAfterMs));
        throw new Error("Store failure");
      },
      startProcessing: async () => {},
      complete: async () => {}
    };

    const { store } = withResilience(failingStore, {
      timeoutMs: 50,
      maxRetries: 3,
      retryDelayMs
    });
    await settle(
      clock,
      t.rejects(store.lookup("key", "fp"), { message: /Timed out/ })
    );
    t.equal(calls, 1, "store calls before the timeout");

    await clock.tickAsync(500);
    t.equal(calls, 1, "store calls in total");
  });
}

test("withResilience - key-exists error from lookup is not retried", async (t) => {
  let calls = 0;
  const duplicateStore = {
    lookup: async () => {
      calls++;
      throw new IdempotencyKeyExistsError("duplicate key");
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store } = withResilience(duplicateStore, { maxRetries: 3 });

  await t.rejects(store.lookup("key", "fp"), IdempotencyKeyExistsError);
  t.equal(calls, 1, "should call the store once");
});

test("withResilience - key-exists error is invoked once and not retried", async (t) => {
  let attempts = 0;
  const duplicateStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      attempts++;
      throw new IdempotencyKeyExistsError("duplicate key");
    },
    complete: async () => {}
  };

  const { store } = withResilience(duplicateStore, { maxRetries: 3 });

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    IdempotencyKeyExistsError,
    "key-exists error should propagate to caller"
  );
  t.equal(attempts, 1, "key-exists error should not be retried");
});

test("withResilience - key-exists error keeps the circuit closed", async (t) => {
  let attempts = 0;
  const duplicateThenSuccessStore = {
    lookup: async () => {
      attempts++;
      if (attempts === 1) {
        throw new IdempotencyKeyExistsError("duplicate key");
      }
      return { byKey: null, byFingerprint: null };
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store, circuit } = withResilience(duplicateThenSuccessStore, {
    maxRetries: 1,
    errorThresholdPercentage: 1,
    volumeThreshold: 1
  });

  await t.rejects(
    store.lookup("key", "fp"),
    IdempotencyKeyExistsError,
    "first lookups throws key-exists error"
  );

  const result = await store.lookup("key", "fp");
  t.same(
    result,
    { byKey: null, byFingerprint: null },
    "subsequent call succeeds"
  );
  t.notOk(
    circuit.opened,
    "circuit should remain closed after key-exists error"
  );
});

test("withResilience - writes are not retried on failure", async (t) => {
  let startAttempts = 0;
  let completeAttempts = 0;
  const failingWriteStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      startAttempts++;
      throw new Error("Temporary failure");
    },
    complete: async () => {
      completeAttempts++;
      throw new Error("Temporary failure");
    }
  };

  const { store } = withResilience(failingWriteStore, { maxRetries: 3 });

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    "Temporary failure"
  );
  await t.rejects(
    store.complete("key", { status: 200, headers: {}, body: "" }),
    "Temporary failure"
  );
  t.equal(startAttempts, 1, "startProcessing should not be retried");
  t.equal(completeAttempts, 1, "complete should not be retried");
});

test("withResilience - indeterminate write commit is not retried into a false duplicate", async (t) => {
  // Simulates the indeterminate-commit ambiguity: first attempt commits on the
  // store but the error hides it; a retry would hit the unique constraint and
  // surface as a false 409 conflict.
  let committed = false;
  let storeCalls = 0;
  const indeterminateStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      storeCalls++;
      if (!committed) {
        committed = true;
        throw new Error("Connection reset");
      }
      throw new IdempotencyKeyExistsError("duplicate key");
    },
    complete: async () => {}
  };

  const { store } = withResilience(indeterminateStore, { maxRetries: 3 });

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    "Connection reset",
    "caller should see the transient error, not a duplicate-key 409"
  );
  t.equal(storeCalls, 1, "the committed write must never be re-issued");
});

test("withResilience - writes still trip the circuit breaker", async (t) => {
  let calls = 0;
  const failingWriteStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
      throw new Error("Failure");
    },
    complete: async () => {}
  };

  const { store, circuit } = withResilience(failingWriteStore, {
    maxRetries: 1,
    errorThresholdPercentage: 1,
    volumeThreshold: 1
  });

  try {
    await store.startProcessing("key", "fp", 60000);
  } catch {
    // Expected
  }

  t.equal(calls, 1, "write should reach the store once");
  t.ok(circuit.opened, "circuit should open after write failures");
});

test("withResilience - respects timeout", async (t) => {
  const clock = fakeClock(t);
  const slowStore = {
    lookup: async () => {
      await new Promise((r) => setTimeout(r, 200));
      return { byKey: null, byFingerprint: null };
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store } = withResilience(slowStore, { timeoutMs: 100 });

  try {
    await settle(clock, store.lookup("key", "fp"));
    t.fail("should have timed out");
  } catch (error) {
    t.ok(error.message.includes("Timed out"), "should throw timeout error");
  }
});

test("withResilience - circuit breaker opens after failures", async (t) => {
  let _attempts = 0;
  const failingStore = {
    lookup: async () => {
      _attempts++;
      throw new Error("Failure");
    },
    startProcessing: async () => {},
    complete: async () => {}
  };

  const { store, circuit } = withResilience(failingStore, {
    maxRetries: 1,
    errorThresholdPercentage: 1,
    volumeThreshold: 1
  });

  // First call should fail
  try {
    await store.lookup("key", "fp");
  } catch {
    // Expected
  }

  t.ok(circuit.opened, "circuit should be open after failures");
});

test("withResilience - complete failures trip the circuit breaker", async (t) => {
  let calls = 0;
  const failingCompleteStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {},
    complete: async () => {
      calls++;
      throw new Error("Failure");
    }
  };

  const { store, circuit } = withResilience(failingCompleteStore, {
    maxRetries: 1,
    errorThresholdPercentage: 1,
    volumeThreshold: 1
  });

  try {
    await store.complete("key", { status: 200, headers: {}, body: "" });
  } catch {
    // Expected
  }

  t.equal(calls, 1, "complete should reach the store once");
  t.ok(circuit.opened, "circuit should open after complete failures");
});

test("withResilience - passes all arguments and returns the claim", async (t) => {
  const calls = [];
  const claim = {};
  const { store } = withResilience({
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async (...args) => {
      calls.push(args);
      return claim;
    },
    complete: async (...args) => {
      calls.push(args);
    },
    close: async () => {}
  });
  const lock = { lockTtlMs: 1 };
  const response = { status: 200, headers: {}, body: "" };
  const claimed = { claim, ttlMs: 2 };

  t.equal(await store.startProcessing("key", "fp", 2, lock), claim);
  await store.complete("key", response, claimed);
  await store.complete("key", response);

  t.strictSame(calls, [
    ["key", "fp", 2, lock],
    ["key", response, claimed],
    ["key", response]
  ]);
});

test("withResilience - lost claims in complete keep the circuit closed", async (t) => {
  const error = new IdempotencyClaimLostError("claim lost");
  const { store, circuit } = withResilience(
    {
      lookup: async () => ({ byKey: null, byFingerprint: null }),
      startProcessing: async () => {},
      complete: async () => {
        throw error;
      },
      close: async () => {}
    },
    { volumeThreshold: 1, errorThresholdPercentage: 1 }
  );

  for (let i = 0; i < 5; i++) {
    await t.rejects(store.complete("key", {}), error);
  }

  t.notOk(circuit.opened);
});

test("withResilience - coalesces concurrent same-key startProcessing", async (t) => {
  let calls = 0;
  let resolveWinner;
  const deferredStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
      return new Promise((resolve) => {
        resolveWinner = resolve;
      });
    },
    complete: async () => {}
  };

  const { store } = withResilience(deferredStore);

  const winner = store.startProcessing("key", "fp", 60000);
  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    new IdempotencyKeyExistsError(
      "startProcessing already in flight for this idempotency key"
    ),
    "concurrent same-key call should get key-exists error without hitting the store"
  );
  t.equal(calls, 1, "store startProcessing should be called exactly once");

  resolveWinner();
  await winner;
  t.equal(calls, 1, "coalescing should not add store calls");
});

test("withResilience - concurrent different-key startProcessing does not coalesce", async (t) => {
  let calls = 0;
  const countingStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
    },
    complete: async () => {}
  };

  const { store } = withResilience(countingStore);

  await Promise.all([
    store.startProcessing("key-1", "fp", 60000),
    store.startProcessing("key-2", "fp", 60000)
  ]);
  t.equal(calls, 2, "different keys should each reach the store");
});

test("withResilience - in-flight entry clears after success", async (t) => {
  let calls = 0;
  const countingStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
    },
    complete: async () => {}
  };

  const { store } = withResilience(countingStore);

  await store.startProcessing("key", "fp", 60000);
  await store.startProcessing("key", "fp", 60000);
  t.equal(calls, 2, "sequential same-key calls should each reach the store");
});

test("withResilience - in-flight entry clears after failure", async (t) => {
  let calls = 0;
  const failingOnceStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
      if (calls === 1) {
        throw new Error("Store failure");
      }
    },
    complete: async () => {}
  };

  const { store } = withResilience(failingOnceStore, { maxRetries: 1 });

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    "first call fails"
  );
  await store.startProcessing("key", "fp", 60000);
  t.equal(calls, 2, "same key should reach the store again after failure");
});

test("withResilience - coalesced loser gets key-exists even when winner fails", async (t) => {
  let calls = 0;
  let rejectWinner;
  const failingWinnerStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
      return new Promise((_resolve, reject) => {
        rejectWinner = reject;
      });
    },
    complete: async () => {}
  };

  const { store } = withResilience(failingWinnerStore, { maxRetries: 1 });

  const winner = wrappedCatch(store.startProcessing("key", "fp", 60000));
  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    IdempotencyKeyExistsError,
    "loser should get key-exists immediately, regardless of winner outcome"
  );
  t.equal(calls, 1, "store should be called once");

  rejectWinner(new Error("Store failure"));
  await t.rejects(
    winner,
    "Store failure",
    "winner's store error should propagate"
  );
});

test("withResilience - concurrent same-key different-fingerprint calls coalesce", async (t) => {
  let calls = 0;
  const countingStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {
      calls++;
    },
    complete: async () => {}
  };

  const { store } = withResilience(countingStore);

  const winner = store.startProcessing("key", "fp-a", 60000);
  await t.rejects(
    store.startProcessing("key", "fp-b", 60000),
    IdempotencyKeyExistsError,
    "coalescing is keyed on the idempotency key, not the fingerprint"
  );
  await winner;
  t.equal(calls, 1, "fingerprint difference should not bypass coalescing");
});

test("withResilience - coalescing guard fires before an open breaker", async (t) => {
  let calls = 0;
  let resolveWinner;
  const mixedStore = {
    lookup: async () => {
      throw new Error("Failure");
    },
    startProcessing: async () => {
      calls++;
      return new Promise((resolve) => {
        resolveWinner = resolve;
      });
    },
    complete: async () => {}
  };

  const { store, circuit } = withResilience(mixedStore, {
    maxRetries: 1,
    errorThresholdPercentage: 1,
    volumeThreshold: 1
  });

  const winner = store.startProcessing("key", "fp", 60000);

  // Open the breaker while the winner's startProcessing is in flight.
  await t.rejects(store.lookup("other", "fp"), "Failure");
  t.ok(circuit.opened, "breaker should be open");

  await t.rejects(
    store.startProcessing("key", "fp", 60000),
    IdempotencyKeyExistsError,
    "loser should see key-exists (guard before breaker), not breaker-open"
  );
  t.equal(calls, 1);

  resolveWinner();
  await winner;
});

test("withResilience - close calls underlying store close", async (t) => {
  let closeCalled = false;
  const mockStore = {
    lookup: async () => ({ byKey: null, byFingerprint: null }),
    startProcessing: async () => {},
    complete: async () => {},
    close: async () => {
      closeCalled = true;
    }
  };

  const { store } = withResilience(mockStore);
  await store.close();

  t.ok(closeCalled, "should call underlying store close");
});

/**
 * Looks up a key one time and records what the options changed.
 * @param {object} clock - From fakeClock
 * @param {Object} options
 * @param {{ delayMs?: number, error?: Error }} [behavior] - How the store answers
 */
async function observeLookup(clock, options, { delayMs = 0, error } = {}) {
  let calls = 0;
  const { store, circuit } = withResilience(
    {
      lookup: async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (error) {
          throw error;
        }
        return { byKey: null, byFingerprint: null };
      },
      startProcessing: async () => {},
      complete: async () => {}
    },
    options
  );
  const message = await settle(
    clock,
    store.lookup("key", "fp").then(
      () => "found",
      (lookupError) => lookupError?.message
    )
  );
  return { message, calls, opened: circuit.opened };
}

const storeError = new Error("Store failure");

for (const { name, options, behavior, expected } of [
  {
    name: "timeoutMs",
    options: {},
    behavior: { delayMs: 700 },
    expected: { message: "Timed out after 500ms", calls: 1, opened: false }
  },
  {
    name: "maxRetries",
    options: { retryDelayMs: 1 },
    behavior: { error: storeError },
    expected: { message: "Store failure", calls: 3, opened: false }
  },
  {
    // The default delay is longer than the timeout, so a wait shows as a timeout.
    name: "retryDelayMs",
    options: { timeoutMs: 50 },
    behavior: { error: storeError },
    expected: { message: "Timed out after 50ms", calls: 1, opened: false }
  },
  {
    name: "volumeThreshold",
    options: { maxRetries: 1 },
    behavior: { error: storeError },
    expected: { message: "Store failure", calls: 1, opened: false }
  }
]) {
  test(`withResilience - ${name}: undefined gives the default`, async (t) => {
    const clock = fakeClock(t);
    t.strictSame(
      await observeLookup(clock, options, behavior),
      expected,
      "omitted"
    );
    t.strictSame(
      await observeLookup(clock, { ...options, [name]: undefined }, behavior),
      expected,
      "undefined"
    );
  });
}

const LOOKUP_FAILED = "Idempotency store lookup failed:";
const START_FAILED = "Idempotency store startProcessing failed:";
const NO_RECORDS = { byKey: null, byFingerprint: null };

/**
 * A wrapped store that takes the outcome of each call from a list. An outcome
 * is a function that returns the result or throws.
 * @param {object} t
 * @param {{lookup?: Function[], startProcessing?: Function[]}} outcomes
 * @param {object} [options]
 * @returns {object}
 */
function loggingFixture(t, outcomes, options) {
  const captured = t.capture(console, "error");
  const { store, circuit } = withResilience(
    {
      lookup: async () => outcomes.lookup.shift()(),
      startProcessing: async () => outcomes.startProcessing.shift()(),
      complete: async () => {
        throw new Error("Complete failure");
      }
    },
    { maxRetries: 1, volumeThreshold: 100, ...options }
  );
  const settle = (promise) => promise.catch(() => {});
  return {
    circuit,
    lookup: () => settle(store.lookup("key", "fp")),
    startProcessing: () => settle(store.startProcessing("key", "fp", 60000)),
    complete: () => settle(store.complete("key", {})),
    logged: () => captured().map(({ args }) => args)
  };
}

const fail = (error) => () => {
  throw error;
};
const hang = () => new Promise(() => {});

test("withResilience - logs a new cause, and a cause that returns after a success", async (t) => {
  const refused = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const refusedAgain = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const reset = Object.assign(new Error(""), { code: "ECONNRESET" });
  const { lookup, logged } = loggingFixture(t, {
    lookup: [
      fail(refused),
      fail(refusedAgain),
      fail(reset),
      () => NO_RECORDS,
      fail(reset)
    ]
  });

  for (let i = 0; i < 5; i++) {
    await lookup();
  }

  t.strictSame(logged(), [
    [LOOKUP_FAILED, refused],
    [LOOKUP_FAILED, reset],
    [LOOKUP_FAILED, reset]
  ]);
});

test("withResilience - logs an error that cannot become a string", async (t) => {
  const { lookup, logged } = loggingFixture(t, {
    lookup: [fail(Object.create(null))]
  });

  await lookup();
  t.match(logged(), [
    [LOOKUP_FAILED, { message: "A value that is not safe to log" }]
  ]);
});

test("withResilience - logs an error with a message that cannot be read", async (t) => {
  const unreadable = {
    get message() {
      throw new Error("unreadable");
    }
  };
  const { lookup, logged } = loggingFixture(t, { lookup: [fail(unreadable)] });

  await lookup();
  t.match(logged(), [
    [LOOKUP_FAILED, { message: "A value that is not safe to log" }]
  ]);
});

test("withResilience - a successful lookup does not repeat the log of startProcessing", async (t) => {
  const readOnly = new Error("read-only transaction");
  const { lookup, startProcessing, logged } = loggingFixture(t, {
    lookup: [() => NO_RECORDS, () => NO_RECORDS],
    startProcessing: [fail(readOnly), fail(readOnly)]
  });

  for (let i = 0; i < 2; i++) {
    await lookup();
    await startProcessing();
  }

  t.strictSame(logged(), [[START_FAILED, readOnly]]);
});

test("withResilience - a lost claim logs nothing and counts as a success", async (t) => {
  const storeError = new Error("Store failure");
  const { startProcessing, logged } = loggingFixture(t, {
    startProcessing: [
      fail(new IdempotencyKeyExistsError("duplicate key")),
      fail(storeError),
      fail(new IdempotencyKeyExistsError("duplicate key")),
      fail(storeError)
    ]
  });

  await startProcessing();
  t.strictSame(logged(), []);

  for (let i = 0; i < 3; i++) {
    await startProcessing();
  }
  t.strictSame(logged(), [
    [START_FAILED, storeError],
    [START_FAILED, storeError]
  ]);
});

test("withResilience - logs a retried failure once, and not if a retry succeeds", async (t) => {
  const storeError = new Error("Store failure");
  const { lookup, logged } = loggingFixture(
    t,
    {
      lookup: [
        fail(storeError),
        () => NO_RECORDS,
        fail(storeError),
        fail(storeError)
      ]
    },
    { maxRetries: 2, retryDelayMs: 1 }
  );

  await lookup();
  t.strictSame(logged(), []);

  await lookup();
  t.strictSame(logged(), [[LOOKUP_FAILED, storeError]]);
});

test("withResilience - logs a timeout once", async (t) => {
  const clock = fakeClock(t);
  const { lookup, logged } = loggingFixture(
    t,
    { lookup: [hang, hang] },
    { timeoutMs: 20 }
  );

  await settle(clock, lookup());
  await settle(clock, lookup());

  const entries = logged();
  t.equal(entries.length, 1);
  t.equal(entries[0][0], LOOKUP_FAILED);
  t.equal(entries[0][1].message, "Timed out after 20ms");
  t.notOk("cause" in entries[0][1], "no attempt failed before the timeout");
});

test("withResilience - the log of a timeout contains the error of the last attempt", async (t) => {
  const clock = fakeClock(t);
  const refused = new Error("connect ECONNREFUSED");
  const denied = new Error("password authentication failed");
  const { lookup, logged } = loggingFixture(
    t,
    { lookup: [fail(refused), hang, fail(refused), hang, fail(denied), hang] },
    { maxRetries: 2, retryDelayMs: 1, timeoutMs: 50 }
  );

  for (let i = 0; i < 3; i++) {
    await settle(clock, lookup());
  }

  t.strictSame(
    logged().map(([message, error]) => [message, error.message, error.cause]),
    [
      [LOOKUP_FAILED, "Timed out after 50ms", refused],
      [LOOKUP_FAILED, "Timed out after 50ms", denied]
    ]
  );
});

test("withResilience - a call that the open circuit rejects logs nothing", async (t) => {
  const storeError = new Error("Store failure");
  const { circuit, lookup, startProcessing, logged } = loggingFixture(
    t,
    { lookup: [fail(storeError)] },
    { errorThresholdPercentage: 1, volumeThreshold: 1 }
  );

  await lookup();
  t.ok(circuit.opened);
  await lookup();
  await startProcessing();

  t.strictSame(logged(), [[LOOKUP_FAILED, storeError]]);
});

test("withResilience - logs a rejection that is not an error object", async (t) => {
  const { lookup, logged } = loggingFixture(t, {
    lookup: [
      fail(undefined),
      fail("first"),
      fail("second"),
      fail({ message: "first" }),
      fail({ message: "second" }),
      fail({ reason: "third" })
    ]
  });

  for (let i = 0; i < 6; i++) {
    await lookup();
  }

  t.strictSame(logged(), [
    [LOOKUP_FAILED, undefined],
    [LOOKUP_FAILED, "first"],
    [LOOKUP_FAILED, "second"],
    [LOOKUP_FAILED, new Error("first")],
    [LOOKUP_FAILED, new Error("second")],
    [LOOKUP_FAILED, new Error("A value that is not safe to log")]
  ]);
});

test("withResilience - logs no other fields of the error", async (t) => {
  const command = { name: "auth", args: ["secret-password"] };
  const denied = Object.assign(new Error("WRONGPASS"), {
    code: "DENIED",
    command
  });
  const wrapped = Object.assign(new Error("lookup failed"), { command });
  wrapped.cause = denied;
  denied.cause = wrapped;
  const { lookup, logged } = loggingFixture(t, { lookup: [fail(wrapped)] });

  await lookup();

  const [[message, error]] = logged();
  t.equal(message, LOOKUP_FAILED);
  t.equal(error.stack, wrapped.stack);
  t.notOk("errno" in error, "a field that the error does not have stays out");
  t.equal(error.cause.message, "WRONGPASS");
  t.equal(error.cause.code, "DENIED");
  t.equal(error.cause.stack, denied.stack);
  t.notMatch(inspect(error, { depth: Infinity }), "secret-password");
  t.equal(wrapped.command, command, "the error of the store does not change");
});

test("withResilience - leaves the log of a failed complete to the adapter", async (t) => {
  const { complete, logged } = loggingFixture(t, {});

  await complete();

  t.strictSame(logged(), []);
});
