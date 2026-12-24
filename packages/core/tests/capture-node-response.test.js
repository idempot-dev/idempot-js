import { ServerResponse } from "node:http";
import { test } from "tap";
import { captureNodeResponse } from "../src/capture-node-response.js";

function createResponse() {
  return new ServerResponse({
    method: "POST",
    httpVersionMajor: 1,
    httpVersionMinor: 1
  });
}

test("records strings and bytes from write and end", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  const reused = Buffer.from("b");

  res.setHeader("X-Test", "sent");
  res.statusCode = 201;
  res.write("61", "hex");
  res.write(reused);
  reused.fill("x");
  res.write("c", () => {});
  res.end("d");

  t.same(read(), {
    status: 201,
    headers: { "x-test": "sent" },
    body: Buffer.from("abcd")
  });
});

test("records a response without a body", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  res.end(() => {});
  t.same(read(), { status: 200, headers: {}, body: Buffer.alloc(0) });
});

for (const [form, args] of Object.entries({
  "an object": [{ "X-Test": "sent" }],
  "a reason and an object": ["Created", { "X-Test": "sent" }],
  "a flat list": [["X-Test", "sent"]],
  "a list of pairs": [[["X-Test", "sent"]]]
})) {
  test(`records the headers of writeHead from ${form}`, async (t) => {
    const res = createResponse();
    const read = captureNodeResponse(res);
    res.writeHead(201, ...args);
    res.end();
    t.same(read(), {
      status: 201,
      headers: { "x-test": "sent" },
      body: Buffer.alloc(0)
    });
  });
}

test("records all values of a header that writeHead repeats", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  res.writeHead(200, ["Link", "a", "link", "b", "Link", "c"]);
  res.end();
  t.same(read().headers, { link: ["a", "b", "c"] });
});

test("does not record calls that fail", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  t.throws(() => res.writeHead(200, { "x-bad": "\n" }));
  t.throws(() => res.write(1));
  res.statusCode = 500;
  res.end("error");
  t.match(read(), { status: 500, body: Buffer.from("error") });
  t.equal(read().headers["x-bad"], undefined);
});

test("records a chunk one time if end calls write", async (t) => {
  const res = createResponse();
  const { end } = res;
  res.end = (chunk) => {
    res.write(chunk);
    return end.call(res);
  };
  const read = captureNodeResponse(res);
  res.end("once");
  t.same(read().body, Buffer.from("once"));
});

test("has the last chunk if end emits finish before it returns", async (t) => {
  const res = createResponse();
  const { end } = res;
  res.end = (chunk) => {
    end.call(res, chunk);
    res.emit("finish");
  };
  const read = captureNodeResponse(res);
  let body;
  res.once("finish", () => (body = read().body));
  res.end("sent");
  t.same(body, Buffer.from("sent"));
});

test("does not record a chunk that write rejects", async (t) => {
  const res = createResponse();
  res.write = () => {
    throw new Error("rejected");
  };
  const read = captureNodeResponse(res);
  t.throws(() => res.write("not sent"), /rejected/);
  res.end("sent");
  t.same(read().body, Buffer.from("sent"));
});

test("ignores a second call to end", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  res.on("error", () => {});
  res.end("sent");
  res.end("not sent");
  t.same(read().body, Buffer.from("sent"));
});
