import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { OrbitClient } from "../lib/orbit-client.mjs";

for (const replyFirst of [false, true]) {
  test(`foreign completion ${replyFirst ? "after" : "before"} admission`, async t => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");

    server.on("connection", peer => {
      peer.on("message", raw => {
        const { id, method } = JSON.parse(raw);
        const send = message => peer.send(JSON.stringify(message));
        const reply = result => send({ id, result });
        const notify = (method, params) => send({ method, params });
        const complete = id => notify("turn/completed", { turn: { id, items: [] } });

        if (method === "initialize") reply({});
        if (method === "thread/start") reply({ thread: { id: "thr" } });
        if (method !== "turn/addUserMessage") return;
        if (!replyFirst) complete("boot");
        reply({ turn: { id: "t-real" } });
        // A separate WebSocket message can still arrive in the same I/O callback
        // as the reply, before its promise continuation has run.
        if (replyFirst) complete("other");
        notify("item/agentMessage/delta", { turnId: "t-real", delta: "OK" });
        notify("item/completed", {
          turnId: "t-real",
          item: { type: "agentMessage", text: "OK" },
        });
        complete("t-real");
      });
    });

    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    // Close the client side first; server.close() waits for open connections.
    t.after(() => {
      socket.terminate();
      for (const peer of server.clients) peer.terminate();
      return new Promise(resolve => server.close(resolve));
    });
    await once(socket, "open");
    const pending = new Map();
    let nextId = 0;
    const client = {
      turnTimeoutMs: 2000,
      close: () => socket.close(),
      rpc(method, params) {
        const id = ++nextId;
        return new Promise(resolve => {
          pending.set(id, resolve);
          socket.send(JSON.stringify({ id, method, params }));
        });
      },
    };
    socket.on("message", raw => {
      const { id, result, method, params } = JSON.parse(raw);
      if (id != null) {
        pending.get(id)(result);
        pending.delete(id);
      } else {
        client.turn.receive(method, params);
      }
    });

    await client.rpc("initialize", {});
    const { thread } = await client.rpc("thread/start", {});
    client.threadId = thread.id;
    const result = await OrbitClient.prototype.runTurn.call(client, "gpt-6.2-sol", "hello");
    assert.equal(result.text, "OK");
  });
}
