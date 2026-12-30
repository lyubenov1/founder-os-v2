import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer, request } from "node:http";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localWebConfig, probeRuntimeWeb } from "@founderos/security";
import { expect, it } from "vitest";
import { signInQueryHeader } from "../src/sign-in-query";

async function listening(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return String((server.address() as AddressInfo).port);
}

it("refuses an occupied web port without touching its listener", async () => {
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.end();
  });
  const port = await listening(listener);
  try {
    const failure = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("../src/serve.ts", import.meta.url)), "start"],
      { env: { ...process.env, FOUNDEROS_WEB_PORT: port } },
    ).catch((error: { code: number; stderr: string }) => error);
    expect(failure).toMatchObject({ code: 1 });
    // One line that says what is known and what to do, no stack trace.
    expect((failure as { stderr: string }).stderr).toBe(
      `The web port ${port} is in use by another process, perhaps an earlier start; stop that process, then start again.\n`,
    );
    expect(connections).toBe(0);
    await once(connect(Number(port), "127.0.0.1").resume(), "close");
    expect(connections).toBe(1);
  } finally {
    listener.close();
  }
}, 30_000);

it.each([
  ["this-runtime", "owned"],
  ["another-runtime", "other"],
  [undefined, "unavailable"],
])(
  "identifies a web server answering %s as %s",
  async (answer, expected) => {
    const server = createHttpServer((_request, response) => {
      // A silent server accepts the request and never replies.
      if (answer)
        response.writeHead(204, { "X-FounderOS-Runtime": answer }).end();
    });
    const port = await listening(server);
    try {
      const web = localWebConfig({
        FOUNDEROS_WEB_PORT: port,
        FOUNDEROS_RUNTIME_WEB_ID: "this-runtime",
      });
      expect(await probeRuntimeWeb(web)).toBe(expected);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
  30_000,
);

it("refuses foreign hosts and cross-site calls to Next's internal endpoints", async () => {
  const reserved = createServer();
  const port = await listening(reserved);
  reserved.close();
  await once(reserved, "close");
  const guard = new URL("../src/next-request-guard.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      `--import=${guard}`,
      "--input-type=module",
      "--eval",
      `import { createServer } from "node:http";
       const server = createServer((request, response) => response.end("ok"));
       server.on("upgrade", (request, socket) => socket.end("HTTP/1.1 101 ok\\r\\n\\r\\n"));
       server.listen(${port}, "127.0.0.1", () => console.log("ready"));`,
    ],
    {
      env: { ...process.env, FOUNDEROS_WEB_PORT: port },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const own = `127.0.0.1:${port}`;
  const status = (path: string, headers: Record<string, string> = {}) =>
    new Promise<number | undefined>((resolve) => {
      const call = request({
        host: "127.0.0.1",
        port,
        path,
        headers: { Host: own, ...headers },
      });
      const done = (code?: number) => {
        resolve(code);
        call.destroy();
      };
      call.on("response", (response) => done(response.statusCode));
      call.on("upgrade", () => done(101));
      call.on("error", () => done());
      call.end();
    });
  const socket = { Connection: "Upgrade", Upgrade: "websocket" };
  const internal = "/__nextjs_attach-nodejs-inspector";
  try {
    await once(child.stdout, "data");
    expect(await status("/")).toBe(200);
    expect(await status("/", { Host: `evil.example:${port}` })).toBe(403);
    expect(await status(internal, { Host: `localhost:${port}` })).toBe(403);
    expect(await status("/", { "Sec-Fetch-Site": "cross-site" })).toBe(200);
    for (const site of ["cross-site", "same-site"]) {
      expect(await status(internal, { "Sec-Fetch-Site": site })).toBe(403);
    }
    // Next reads these as the same address.
    for (const path of [
      "/x/..\\__nextjs_launch-editor",
      "/%5F_nextjs_launch-editor",
      "/%zz",
    ])
      expect(await status(path, { "Sec-Fetch-Site": "cross-site" }), path).toBe(
        403,
      );
    expect(await status(internal, { "Sec-Fetch-Site": "same-origin" })).toBe(
      200,
    );
    expect(await status("/", socket)).toBe(101);
    expect(
      await status("/", { ...socket, Host: `evil.example:${port}` }),
    ).toBeUndefined();
  } finally {
    child.kill();
    await once(child, "exit");
  }
}, 30_000);

it("moves a query with a sign-in code out of the address", async () => {
  const reserved = createServer();
  const port = await listening(reserved);
  reserved.close();
  await once(reserved, "close");
  const guard = new URL("../src/next-request-guard.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      `--import=${guard}`,
      "--input-type=module",
      "--eval",
      `import { createServer } from "node:http";
       createServer(({ url, headers }, response) =>
         response.end(JSON.stringify([url, headers["${signInQueryHeader}"]])),
       ).listen(${port}, "127.0.0.1", () => console.log("ready"));`,
    ],
    {
      env: { ...process.env, FOUNDEROS_WEB_PORT: port },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const seen = async (path: string): Promise<unknown> =>
    (await fetch(`http://127.0.0.1:${port}${path}`)).json();
  try {
    await once(child.stdout, "data");
    const callback = "/api/codex-plan/callback";
    for (const query of [
      "?code=made-up&state=x",
      "?state=x&code=made-up",
      "?state=x&%63ode=made-up",
    ])
      expect(await seen(callback + query)).toEqual([callback, query]);
    for (const path of ["/", `${callback}?error=x&state=y`, "/search?q=code"])
      expect(await seen(path)).toEqual([path, null]);
  } finally {
    child.kill();
    await once(child, "exit");
  }
}, 30_000);

it.each(["", 'server.on("checkContinue", answer);'])(
  "drops a sign-in header that came with the request %s",
  async (listener) => {
    const reserved = createServer();
    const port = await listening(reserved);
    reserved.close();
    await once(reserved, "close");
    const guard = new URL("../src/next-request-guard.ts", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        `--import=${guard}`,
        "--input-type=module",
        "--eval",
        `import { createServer } from "node:http";
         const seen = (request) => JSON.stringify([
           request.url,
           request.headers["${signInQueryHeader}"] ?? null,
           request.headers["x-kept"],
           request.headersDistinct["${signInQueryHeader}"] ?? null,
           request.rawHeaders.join().toLowerCase().includes("forged"),
         ]);
         const answer = (request, response) =>
           response.writeHead(200, { Connection: "close" }).end(seen(request));
         const server = createServer(answer);
         server.on("upgrade", (request, socket) =>
           socket.end("HTTP/1.1 101 ok\\r\\n\\r\\n" + seen(request)));
         ${listener}
         server.listen(${port}, "127.0.0.1", () => console.log("ready"));`,
      ],
      {
        env: { ...process.env, FOUNDEROS_WEB_PORT: port },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const seen = async (path: string, ...headers: string[]) => {
      const socket = connect(Number(port), "127.0.0.1");
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          ...headers,
          "X-Kept: yes",
        ].join("\r\n") + "\r\n\r\n",
      );
      let answer = "";
      for await (const part of socket.setEncoding("utf8"))
        answer += String(part);
      return JSON.parse(/\[.*\]/.exec(answer)?.[0] ?? "null") as unknown;
    };
    const callback = "/api/codex-plan/callback";
    const forged = `${signInQueryHeader}: ?code=forged&state=forged`;
    try {
      await once(child.stdout, "data");
      for (const headers of [
        [forged],
        [forged, forged],
        [forged.replace(signInQueryHeader, "X-FounderOS-Sign-In-QUERY")],
        [forged, "Expect: 100-continue"],
        [forged, "Connection: Upgrade", "Upgrade: websocket"],
      ])
        expect(await seen(callback, ...headers), headers.join()).toEqual([
          callback,
          null,
          "yes",
          null,
          false,
        ]);
      expect(await seen(`${callback}?code=real`, forged, forged)).toEqual([
        callback,
        "?code=real",
        "yes",
        null,
        false,
      ]);
    } finally {
      child.kill();
      await once(child, "exit");
    }
  },
  30_000,
);
