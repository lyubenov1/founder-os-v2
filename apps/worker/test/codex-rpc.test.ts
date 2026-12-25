import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import {
  classifyMessage,
  RpcClient,
  RpcDisconnectedError,
  RpcTimeoutError,
} from "../src/codex/rpc.js";

function connect(maxLineBytes?: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const notifications: unknown[] = [];
  const requests: unknown[] = [];
  const client = new RpcClient({
    input,
    output,
    ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
    onNotification: (method, params) => notifications.push([method, params]),
    onRequest: (id, method) => requests.push([id, method]),
  });
  /** Delivers each chunk on its own. */
  const receive = async (...chunks: (string | Buffer)[]) => {
    for (const chunk of chunks) {
      input.write(chunk);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { client, input, output, notifications, requests, receive };
}

it("joins a line split over several chunks, also inside a character", async () => {
  const { client, receive } = connect();
  const reply = client.request("a");
  const bytes = Buffer.from('{"id":1,"result":"é"}\n');
  const middle = bytes.indexOf(0xc3) + 1;
  await receive(
    bytes.subarray(0, 4),
    bytes.subarray(4, middle),
    bytes.subarray(middle),
  );
  await expect(reply).resolves.toBe("é");
});

it("handles several messages in one chunk, in order, and replies out of order", async () => {
  const { client, notifications, requests, receive } = connect();
  const replies = [client.request("a"), client.request("b")];
  await receive(
    [
      '{"method":"n","params":1}',
      '{"id":2,"result":"second"}',
      '{"id":"r","method":"ask"}',
      '{"method":"n","params":2}',
      '{"id":1,"result":"first"}',
      "",
    ].join("\n"),
  );
  await expect(Promise.all(replies)).resolves.toEqual(["first", "second"]);
  expect(notifications).toEqual([
    ["n", 1],
    ["n", 2],
  ]);
  expect(requests).toEqual([["r", "ask"]]);
});

it("drops an oversized line, whole or in chunks, and reads the next one", async () => {
  const { client, notifications, receive } = connect(64);
  const reply = client.request("a");
  const long = `{"method":"n","params":"${"x".repeat(80)}"}\n`;
  await receive(long, long.slice(0, 70), long.slice(70));
  await receive('{"id":1,"result":true}\n');
  await expect(reply).resolves.toBe(true);
  expect(notifications).toEqual([]);
});

it("settles no call from a malformed, ambiguous or unknown reply", async () => {
  const { client, receive } = connect();
  let settled = false;
  const reply = client.request("a").finally(() => (settled = true));
  await receive(
    '{"id":1,"result":\n',
    "[]\n",
    '{"id":1}\n',
    '{"id":1,"result":1,"error":{"code":1,"message":"x"}}\n',
    '{"id":1,"method":"a","result":1}\n',
    '{"id":1,"error":"x"}\n',
    '{"id":"1","result":1}\n',
    '{"id":2,"result":1}\n',
    '{"id":null,"error":{"code":1,"message":"x"}}\n',
  );
  expect(settled).toBe(false);
  await receive('{"id":1,"result":"real"}\n');
  await expect(reply).resolves.toBe("real");
});

it.each([
  [{ method: "a", id: 0 }, "request"],
  [{ method: "a", id: "x" }, "request"],
  [{ method: "a" }, "notification"],
  [{ id: 1, result: null }, "response"],
  [{ id: null, error: { code: -32700, message: "x" } }, "error"],
  [{ method: "a", id: null }, undefined],
  [{ method: "a", id: 1.5 }, undefined],
  [{ method: "a", error: { code: 1, message: "x" } }, undefined],
  [{ id: null, result: 1 }, undefined],
  [null, undefined],
])("classifies %j as %s", (message, kind) => {
  expect(classifyMessage(message)?.kind).toBe(kind);
});

it("rejects calls on an error reply, a timeout and a cut line at the end", async () => {
  const { client, input, receive } = connect();
  const refused = expect(client.request("a")).rejects.toMatchObject({
    name: "RpcError",
    code: -32600,
  });
  await receive('{"id":1,"error":{"code":-32600,"message":"x"}}\n');
  await refused;
  await expect(client.request("b", {}, 10)).rejects.toBeInstanceOf(
    RpcTimeoutError,
  );
  const cut = expect(client.request("c")).rejects.toBeInstanceOf(
    RpcDisconnectedError,
  );
  await receive('{"id":3,"result":{}');
  input.end();
  await cut;
});

it("writes one message per line and answers with the exact request ID", async () => {
  const { client, output } = connect();
  const wide = 9223372036854775807n;
  client.notify("n", { text: "a\nb" });
  await client.respond(0, "zero");
  await client.respond("0", "text");
  await client.respond(wide, "wide");
  expect(String(output.read()).split("\n")).toEqual([
    '{"method":"n","params":{"text":"a\\nb"}}',
    '{"id":0,"result":"zero"}',
    '{"id":"0","result":"text"}',
    `{"id":${wide},"result":"wide"}`,
    "",
  ]);
});
