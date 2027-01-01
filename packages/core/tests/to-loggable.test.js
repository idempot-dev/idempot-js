import { inspect } from "node:util";
import { test } from "tap";
import { toLoggable } from "@idempot/core";

test("toLoggable - copies only the fields that are safe to log", (t) => {
  const cause = Object.assign(new Error("refused"), { password: "secret" });
  const error = Object.assign(new Error("failed", { cause }), {
    code: "E1",
    errno: 7,
    command: "secret"
  });

  const copy = toLoggable(error);

  t.match(copy, {
    message: "failed",
    stack: error.stack,
    code: "E1",
    errno: 7
  });
  t.equal(copy.cause.message, "refused");
  t.notOk("command" in copy);
  t.notOk("password" in copy.cause);
  t.end();
});

test("toLoggable - keeps three causes", (t) => {
  let error = new Error("cause 4");
  for (const message of ["cause 3", "cause 2", "cause 1", "failed"]) {
    error = new Error(message, { cause: error });
  }

  const messages = [];
  for (let copy = toLoggable(error); copy; copy = copy.cause) {
    messages.push(copy.message);
  }
  t.same(messages, ["failed", "cause 1", "cause 2", "cause 3"]);
  t.end();
});

const noString = Object.create(null);
const PLACEHOLDER = "A value that is not safe to log";
for (const [name, error, expected] of [
  ["an error", noString, { message: PLACEHOLDER }],
  ["a message", { message: noString }, { message: PLACEHOLDER }],
  [
    "a cause",
    new Error("failed", { cause: noString }),
    { message: "failed", cause: { message: PLACEHOLDER } }
  ]
]) {
  test(`toLoggable - accepts ${name} that cannot become a string`, (t) => {
    t.match(toLoggable(error), expected);
    t.end();
  });
}

for (const field of ["stack", "code", "errno"]) {
  test(`toLoggable - does not show the content of an object in ${field}`, (t) => {
    const copy = toLoggable({ message: "m", [field]: { password: "secret" } });
    t.notMatch(inspect(copy), "secret");
    t.end();
  });
}

for (const field of ["message", "stack", "code", "errno", "cause"]) {
  test(`toLoggable - accepts an error if a read of ${field} throws`, (t) => {
    const error = Object.defineProperty(new Error("failed"), field, {
      get() {
        throw new Error("unreadable");
      }
    });
    t.equal(toLoggable(error).message, PLACEHOLDER);
    t.end();
  });
}

const withSecret = () => Object.assign(() => {}, { password: "secret" });
for (const [name, error] of [
  ["an array", ["AUTH", "secret"]],
  ["an array in message", { message: ["AUTH", "secret"] }],
  [
    "an array in message and in stack",
    { message: ["AUTH", "secret"], stack: "Error: AUTH,secret\n    at f" }
  ],
  ["a function", withSecret()],
  ["a function in message", { message: () => "secret" }],
  ["a function in cause", new Error("failed", { cause: withSecret() })],
  ["a Buffer", Buffer.from("secret")],
  ["a URL", new URL("redis://user:secret@localhost")],
  ["an object with its own toString", { toString: () => "secret" }]
]) {
  test(`toLoggable - does not show the content of ${name}`, (t) => {
    t.notMatch(inspect(toLoggable(error)), "secret");
    t.end();
  });
}

test("toLoggable - describes an object without a message", (t) => {
  t.equal(toLoggable({ password: "secret" }).message, PLACEHOLDER);
  t.end();
});

for (const value of ["failed", 42, 42n, true, Symbol("s"), null, undefined]) {
  test(`toLoggable - keeps a thrown ${value === null ? "null" : typeof value}`, (t) => {
    t.equal(toLoggable(value), value);
    t.end();
  });
}

test("toLoggable - converts a number in message to a string", (t) => {
  t.equal(toLoggable({ message: 42 }).message, "42");
  t.end();
});
