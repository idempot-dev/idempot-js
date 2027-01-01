import sinon from "sinon";
import { test } from "tap";
import { withResilience } from "@idempot/core";
import {
  CONNECT_TIMEOUT_MS,
  StoreSetup,
  mergePoolOptions
} from "@idempot/core/store-setup";

const LOCKED = 1205;

/**
 * A setup with one fake connection, a recorded console.error and fake timers.
 * @param {object} t
 * @returns {object}
 */
function setupFixture(t) {
  const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const log = sinon.stub(console, "error");
  t.teardown(() => {
    clock.restore();
    log.restore();
  });
  const connection = {};
  const handle = {
    connect: sinon.fake.resolves(connection),
    close: sinon.fake(),
    closeLate: sinon.fake()
  };
  const setup = new StoreSetup([LOCKED]);
  const run = (work) => setup.run(() => handle, work);
  return { clock, log, connection, handle, setup, run };
}

function lockError() {
  return Object.assign(new Error("locked"), { errno: LOCKED });
}

test("mergePoolOptions - prefers a top-level option, but not an undefined one", async (t) => {
  const connection = { host: "nested", port: 1, user: "nested" };
  const topLevelOptions = { host: "top", port: undefined, max: 0 };

  t.strictSame(mergePoolOptions(connection, topLevelOptions), {
    host: "top",
    port: 1,
    user: "nested",
    max: 0
  });
  t.strictSame(
    connection,
    { host: "nested", port: 1, user: "nested" },
    "does not change its arguments"
  );
});

test("mergePoolOptions - accepts options without a connection", async (t) => {
  t.strictSame(mergePoolOptions(undefined, { host: "top", port: undefined }), {
    host: "top"
  });
});

test("StoreSetup - run returns the result and closes the connection", async (t) => {
  const { clock, connection, handle, run } = setupFixture(t);

  const result = await run(async (given) => {
    t.equal(given, connection);
    t.equal(handle.close.callCount, 0);
    return "result";
  });

  t.equal(result, "result");
  t.same(handle.close.args, [[connection]]);
  t.equal(handle.closeLate.callCount, 0);
  t.equal(clock.countTimers(), 0);
});

test("StoreSetup - run fails if the connection cannot open", async (t) => {
  const { clock, setup } = setupFixture(t);
  const failure = new Error("closed");

  await t.rejects(
    setup.run(() => {
      throw failure;
    }),
    failure
  );
  t.equal(clock.countTimers(), 0);
});

test("StoreSetup - run closes the connection after an error", async (t) => {
  const { connection, handle, run } = setupFixture(t);
  const failure = new Error("denied");

  await t.rejects(
    run(async () => {
      throw failure;
    }),
    failure
  );
  t.same(handle.close.args, [[connection]]);
});

test("StoreSetup - run stops after 5 seconds", async (t) => {
  const { clock, connection, handle, run } = setupFixture(t);

  const result = run(() => new Promise(() => {}));
  result.catch(() => {});
  await clock.tickAsync(4999);
  t.equal(handle.close.callCount, 0);
  await clock.tickAsync(1);

  await t.rejects(result, {
    message: "The setup of the idempotency store did not finish in 5000 ms",
    cause: undefined
  });
  t.same(handle.close.args, [[connection]]);
});

test("CONNECT_TIMEOUT_MS - ends a connection attempt before the setup stops", async (t) => {
  const { clock, run } = setupFixture(t);

  const result = run(() => new Promise(() => {}));
  let isStopped = false;
  result.catch(() => (isStopped = true));
  await clock.tickAsync(CONNECT_TIMEOUT_MS);

  t.equal(isStopped, false);
});

test("StoreSetup - a connection that arrives after the limit does no work", async (t) => {
  const { clock, connection, handle, run } = setupFixture(t);
  const arrival = Promise.withResolvers();
  handle.connect = () => arrival.promise;
  const work = sinon.fake();

  const result = run(work);
  result.catch(() => {});
  await clock.tickAsync(5000);
  await t.rejects(result, /did not finish/);
  t.same(handle.close.args, [[undefined]]);

  arrival.resolve(connection);
  await clock.tickAsync(0);
  t.same(handle.closeLate.args, [[connection]]);
  t.equal(handle.close.callCount, 1);
  t.equal(work.callCount, 0);
});

test("StoreSetup - a connection attempt that fails after the limit has no effect", async (t) => {
  const { clock, handle, run } = setupFixture(t);
  const arrival = Promise.withResolvers();
  handle.connect = () => arrival.promise;

  const result = run(sinon.fake());
  result.catch(() => {});
  await clock.tickAsync(5000);
  await t.rejects(result, /did not finish/);

  // An unhandled rejection makes tap fail this test.
  arrival.reject(new Error("timeout"));
  await clock.tickAsync(0);
  t.equal(handle.close.callCount, 1);
});

test("StoreSetup - retryLocked tries again only after a lock error", async (t) => {
  const { run } = setupFixture(t);
  const failure = new Error("denied");
  const outcomes = [lockError(), lockError(), failure];

  const attempt = sinon.fake(async () => {
    throw outcomes.shift();
  });

  await t.rejects(
    run((connection, retryLocked) => retryLocked(attempt)),
    failure
  );
  t.equal(attempt.callCount, 3);
});

test("StoreSetup - retryLocked gives a rejection without an error to the caller", async (t) => {
  const { run } = setupFixture(t);
  const result = run((connection, retryLocked) =>
    retryLocked(() => Promise.reject(null))
  );
  t.equal(await result.catch((error) => error), null);
});

test("StoreSetup - run does not try again without retryLocked", async (t) => {
  const { run } = setupFixture(t);
  const failure = lockError();
  const work = sinon.fake.rejects(failure);

  await t.rejects(run(work), failure);
  t.equal(work.callCount, 1);
});

test("StoreSetup - retryLocked stops at the limit, with the last lock error as the cause", async (t) => {
  const { clock, run } = setupFixture(t);
  const errors = [];
  const attempt = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    errors.push(lockError());
    throw errors.at(-1);
  };

  const result = run((connection, retryLocked) => retryLocked(attempt));
  const failure = result.catch((error) => error);
  await clock.tickAsync(20000);

  t.equal((await failure).cause, errors[1]);
  t.equal(errors.length, 3, "no attempt starts after the limit");
});

test("StoreSetup - operations share one setup until it fails", async (t) => {
  const { setup } = setupFixture(t);
  const start = sinon.stub();
  start.onFirstCall().rejects(new Error("down"));
  start.resolves();

  const first = [setup.ready(start), setup.ready(start)];
  for (const operation of first) {
    await t.rejects(operation, /down/);
  }
  t.equal(start.callCount, 1);

  await Promise.all([setup.ready(start), setup.ready(start)]);
  await setup.ready(start);
  t.equal(start.callCount, 2);
});

test("StoreSetup - logs each new cause of a failure once", async (t) => {
  const { log, setup } = setupFixture(t);
  const refused = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const reset = Object.assign(new Error(""), { code: "ECONNRESET" });
  const denied = Object.assign(new Error("denied"), { code: "ECONNRESET" });
  const blocked = Object.assign(new Error("denied"), {
    code: "ECONNRESET",
    cause: { code: "LOCKED" }
  });

  for (const error of [refused, refused, reset, denied, denied, blocked]) {
    await t.rejects(
      setup.ready(async () => {
        throw error;
      }),
      error
    );
  }

  t.same(
    log.args,
    [refused, reset, denied, blocked].map((error) => [
      "Failed to set up the idempotency table:",
      error
    ])
  );
});

test("StoreSetup - the log of a failure contains only the safe fields", async (t) => {
  const { log, setup } = setupFixture(t);
  const denied = Object.assign(new Error("denied"), {
    code: "ER_ACCESS_DENIED",
    errno: 1045,
    config: { password: "secret" }
  });

  await t.rejects(
    setup.ready(() => Promise.reject(denied)),
    denied
  );

  const [, error] = log.args[0];
  t.equal(error.message, "denied");
  t.equal(error.code, "ER_ACCESS_DENIED");
  t.equal(error.errno, 1045);
  t.equal(error.stack, denied.stack);
  t.equal(error.config, undefined);
});

/**
 * The messages that the store and the middleware log for two failed lookups.
 * @param {object} t
 * @param {(setup: StoreSetup) => Promise<void>} runSetup
 * @param {number} duration - Time in milliseconds until each lookup ends
 * @returns {Promise<string[]>}
 */
async function logOfFailedLookups(t, runSetup, duration) {
  const { clock, log, setup } = setupFixture(t);
  const { store } = withResilience(
    { lookup: () => setup.ready(() => runSetup(setup)) },
    { maxRetries: 1, timeoutMs: 500 }
  );
  for (let i = 0; i < 2; i++) {
    const lookup = store.lookup("key", "fp");
    lookup.catch(() => {});
    await clock.tickAsync(duration);
    await t.rejects(lookup);
  }
  return log.args.map(([message, error]) => `${message} ${error.message}`);
}

test("StoreSetup - the middleware does not log a failure that the store logged", async (t) => {
  const log = await logOfFailedLookups(
    t,
    () => Promise.reject(new Error("denied")),
    0
  );

  t.strictSame(log, ["Failed to set up the idempotency table: denied"]);
});

test("StoreSetup - the middleware logs a failure after the setup", async (t) => {
  const { log, setup } = setupFixture(t);
  const outcomes = [new Error("denied"), undefined];
  const { store } = withResilience(
    {
      async lookup() {
        await setup.ready(async () => {
          const error = outcomes.shift();
          if (error) {
            throw error;
          }
        });
        throw new Error("denied");
      }
    },
    { maxRetries: 1 }
  );

  await t.rejects(store.lookup("key", "fp"));
  await t.rejects(store.lookup("key", "fp"));

  t.strictSame(
    log.args.map(([message]) => message),
    [
      "Failed to set up the idempotency table:",
      "Idempotency store lookup failed:"
    ]
  );
});

test("StoreSetup - a setup can fail with a value that is not an object", async (t) => {
  const { log, setup } = setupFixture(t);

  const failure = setup.ready(() => Promise.reject("denied"));

  t.equal(await failure.catch((error) => error), "denied");
  t.strictSame(log.args, [
    ["Failed to set up the idempotency table:", "denied"]
  ]);
});

test("StoreSetup - the middleware logs a timeout, and the store logs its cause", async (t) => {
  const log = await logOfFailedLookups(
    t,
    () =>
      new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error("denied")), 1000);
      }),
    1000
  );

  t.strictSame(log, [
    "Idempotency store lookup failed: Timed out after 500ms",
    "Failed to set up the idempotency table: denied"
  ]);
});

test("StoreSetup - the middleware logs a call after close", async (t) => {
  const log = await logOfFailedLookups(
    t,
    (setup) => {
      setup.close();
      return Promise.reject(new Error("The pool is closed"));
    },
    0
  );

  t.strictSame(log, ["Idempotency store lookup failed: The pool is closed"]);
});

test("StoreSetup - close ends the work in progress without a log", async (t) => {
  const { clock, connection, handle, log, setup, run } = setupFixture(t);
  const operation = setup.ready(() => run(() => new Promise(() => {})));
  operation.catch(() => {});
  await clock.tickAsync(0);
  t.equal(setup.closed, false);

  setup.close();

  t.equal(setup.closed, true);
  t.same(handle.close.args, [[connection]], "before close() returns");
  await t.rejects(operation, /The idempotency store is closed/);
  t.equal(clock.countTimers(), 0);
  t.equal(log.callCount, 0);
});

test("StoreSetup - close without a setup", async (t) => {
  const { setup } = setupFixture(t);

  setup.close();

  t.equal(setup.closed, true);
});
