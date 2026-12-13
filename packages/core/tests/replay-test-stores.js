import { createRaceStubStore } from "./race-store-helper.js";

export const TEST_COOKIES = Object.freeze([
  "first=1; Path=/",
  "second=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"
]);

export function createCaptureTestStore() {
  const { promise: completed, resolve } = Promise.withResolvers();
  return {
    completed,
    store: {
      async lookup() {
        return { byKey: null, byFingerprint: null };
      },
      async startProcessing() {},
      async complete(_key, response) {
        resolve(response);
      },
      async close() {}
    }
  };
}

export function replayTestStores() {
  const record = {
    status: "complete",
    response: {
      status: 202,
      headers: { "sEt-CoOkIe": "stored=1", "x-test": "cached" },
      body: "saved response"
    }
  };

  return [
    [
      "initial lookup",
      {
        async lookup(key, fingerprint) {
          return {
            byKey: { ...record, key, fingerprint },
            byFingerprint: null
          };
        },
        async startProcessing() {
          throw new Error("completed requests must not claim a key");
        },
        async complete() {
          throw new Error("completed requests must not write a response");
        },
        async close() {}
      }
    ],
    ["claim conflict", createRaceStubStore({ secondLookup: record })]
  ];
}
