import { once } from "node:events";
import { createConnection, createServer } from "node:net";

export async function createRedisReplyProxy(t, { host, port }) {
  const dropped = Promise.withResolvers();
  const reconnect = Promise.withResolvers();
  const sockets = new Set();
  let first = true;
  let dropNextReply = false;

  function track(socket) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  }

  const server = createServer((downstream) => {
    track(downstream);
    const gate = first ? Promise.resolve() : reconnect.promise;
    first = false;
    void gate.then(() => {
      if (downstream.destroyed) {
        return;
      }
      const upstream = createConnection({ host, port });
      track(upstream);
      downstream.once("close", () => upstream.destroy());
      upstream.once("close", () => downstream.destroy());
      downstream.pipe(upstream);
      upstream.on("data", (chunk) => {
        if (dropNextReply) {
          dropNextReply = false;
          downstream.destroy();
          upstream.destroy();
          dropped.resolve();
        } else {
          downstream.write(chunk);
        }
      });
    });
  });
  t.teardown(() => {
    reconnect.resolve();
    for (const socket of sockets) {
      socket.destroy();
    }
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return {
    port: server.address().port,
    dropNextReply() {
      dropNextReply = true;
      return dropped.promise;
    },
    allowReconnect: reconnect.resolve
  };
}
