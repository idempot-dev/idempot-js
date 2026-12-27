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

const noString = Object.create(null);
const PLACEHOLDER = "A value that cannot become a string";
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
  test(`toLoggable - throws for an error if a read of ${field} throws`, (t) => {
    const error = Object.defineProperty(new Error("failed"), field, {
      get() {
        throw new Error("unreadable");
      }
    });
    t.throws(() => toLoggable(error), { message: "unreadable" });
    t.end();
  });
}
