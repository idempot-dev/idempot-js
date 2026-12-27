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
for (const [name, error] of [
  ["an error", noString],
  ["a message", { message: noString }],
  ["a cause", new Error("failed", { cause: noString })]
]) {
  test(`toLoggable - throws for ${name} that cannot become a string`, (t) => {
    t.throws(() => toLoggable(error), TypeError);
    t.end();
  });
}
