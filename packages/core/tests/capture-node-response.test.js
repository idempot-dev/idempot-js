import { once } from "node:events";
import http, { ServerResponse } from "node:http";
import http2 from "node:http2";
import net from "node:net";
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

test("gives the record to onEnd one time", async (t) => {
  const res = createResponse();
  const records = [];
  captureNodeResponse(res, undefined, (record) => records.push(record));
  res.on("error", () => {});
  t.throws(() => res.end(1));
  res.write("a");
  t.same(records, []);
  res.end("b");
  res.end("c");
  t.same(records, [{ status: 200, headers: {}, body: Buffer.from("ab") }]);
});

test("reads the status and the headers from the response if Node skips writeHead", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  res.statusCode = 201;
  res.setHeader("X-Test", "sent");
  res.destroy();
  res.end("not sent");
  t.same(read(), {
    status: 201,
    headers: { "x-test": "sent" },
    body: Buffer.from("not sent")
  });
});

test("keeps the headers of writeHead after a disconnect", async (t) => {
  const res = createResponse();
  const read = captureNodeResponse(res);
  res.destroy();
  res.writeHead(201, { "X-Test": "sent" });
  res.end("not sent");
  t.match(read(), { status: 201, headers: { "x-test": "sent" } });
});

for (const [name, status, contentLength, isDisconnected, calls] of [
  ["a 5xx status", 500, 4, false, 1],
  ["a short body", 201, 5, false, 1],
  ["a 5xx status after a disconnect", 500, 4, true, 0],
  ["a short body after a disconnect", 201, 5, true, 0],
  ["a full body after a disconnect", 201, 4, true, 1],
  ["a 4xx status after a disconnect", 422, 4, true, 1]
]) {
  test(`calls onEnd ${calls} times for ${name}`, async (t) => {
    const res = createResponse();
    let ends = 0;
    captureNodeResponse(res, undefined, () => ends++);
    if (isDisconnected) {
      res.destroy();
    }
    res.writeHead(status, { "Content-Length": contentLength });
    res.end("body");
    t.equal(ends, calls);
  });
}

for (const [name, isDisconnected, calls] of [
  ["an incomplete request", false, 1],
  ["an incomplete request after a disconnect", true, 0]
]) {
  test(`calls onEnd ${calls} times for ${name}`, async (t) => {
    const res = createResponse();
    let ends = 0;
    res.req.complete = false;
    captureNodeResponse(res, undefined, () => ends++);
    if (isDisconnected) {
      res.destroy();
    }
    res.statusCode = 400;
    res.end("body");
    t.equal(ends, calls);
  });
}

for (const [status, calls] of [
  [201, 1],
  [500, 0]
]) {
  test(`calls onEnd ${calls} times for status ${status} after an HTTP/2 disconnect`, async (t) => {
    const server = http2.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.teardown(() => server.close());
    const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
    client.on("error", () => {});
    const request = client.request({ ":method": "POST" });
    request.on("error", () => {});
    request.end();

    const [, res] = await once(server, "request");
    const records = [];
    captureNodeResponse(res, undefined, (record) => records.push(record));
    const closed = once(res, "close");
    client.destroy();
    await closed;
    res.statusCode = status;
    res.setHeader("X-Test", "sent");
    res.end("body");
    t.same(
      records,
      Array(calls).fill({
        status,
        headers: { "x-test": "sent" },
        body: Buffer.from("body")
      })
    );
  });
}

for (const [name, status, headers] of [
  ["the error of a body parser", 400, {}],
  ["a short body", 201, { "Content-Length": 100 }]
]) {
  test(`does not call onEnd for ${name} if the request aborts before Node closes the response`, async (t) => {
    const server = http.createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.teardown(() => server.close());
    const client = http.request({
      port: server.address().port,
      host: "127.0.0.1",
      method: "POST",
      headers: { "content-length": 9 }
    });
    client.on("error", () => {});
    client.write("part");

    const [req, res] = await once(server, "request");
    const records = [];
    captureNodeResponse(res, undefined, (record) => records.push(record));
    const aborted = new Promise((resolve) => {
      req.on("error", () => {});
      req.on("aborted", () => {
        t.equal(res.destroyed, false);
        res.writeHead(status, headers);
        res.end("body");
        resolve();
      });
    });
    client.destroy();
    await aborted;
    t.same(records, []);
  });
}

test("does not call onEnd for a pipelined request that aborts before its response has a socket", async (t) => {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.teardown(() => server.close());
  const secondRequest = new Promise((resolve) => {
    server.on("request", (req, res) => {
      if (req.url === "/second") {
        resolve([req, res]);
      }
    });
  });
  const client = net.connect(server.address().port, "127.0.0.1");
  client.write(
    "GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n" +
      "POST /second HTTP/1.1\r\nHost: localhost\r\nContent-Length: 9\r\n\r\npart"
  );

  const [req, res] = await secondRequest;
  const records = [];
  captureNodeResponse(res, undefined, (record) => records.push(record));
  const aborted = new Promise((resolve) => {
    req.on("error", () => {});
    req.on("aborted", () => {
      t.equal(res.socket, null);
      res.statusCode = 400;
      res.end("aborted");
      resolve();
    });
  });
  client.destroy();
  await aborted;
  t.same(records, []);
});
