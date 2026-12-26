#!/usr/bin/env node
/* global process, setTimeout, setInterval -- Node script, outside the TypeScript project */
// Scriptable stand-in for `codex app-server --listen stdio://`, for offline
// tests of the worker. Never contacts a model. Its mode is read from
// $CODEX_HOME/fake-mode.json. It appends its PID to $CODEX_HOME/fake.pid and
// every request method (with threadId) to $CODEX_HOME/fake-methods.log.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.0.0-fake\n");
  process.exit(0);
}

const home = process.env.CODEX_HOME ?? ".";
const modeFile = join(home, "fake-mode.json");
const config = existsSync(modeFile)
  ? JSON.parse(readFileSync(modeFile, "utf8"))
  : { mode: "hang" };
const { mode } = config;

appendFileSync(join(home, "fake.pid"), `${process.pid}\n`);
// Commands that outlive the server: each ignores SIGTERM, and one with
// `ownSession` leaves the server's group and session, as Codex's commands do.
const childFile = join(home, "fake-children.pid");
if (config.children && existsSync(childFile)) {
  // Which commands of earlier servers still run as this one starts.
  const running = readFileSync(childFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((pid) => {
      try {
        return process.kill(Number(pid), 0);
      } catch {
        return false;
      }
    });
  appendFileSync(join(home, "fake-started.log"), `running ${running}\n`);
}
for (const { ownSession } of config.children ?? []) {
  const child = spawn(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
    { detached: Boolean(ownSession), stdio: "ignore" },
  );
  appendFileSync(childFile, `${child.pid}\n`);
}
serve();

function serve() {
  const send = (message) =>
    process.stdout.write(`${JSON.stringify(message)}\n`);
  const log = (line) =>
    appendFileSync(join(home, "fake-methods.log"), `${line}\n`);

  if (config.logEnvironment)
    log(`environment ${Object.keys(process.env).sort()}`);
  if (mode === "stop-hang") process.on("SIGTERM", () => log("SIGTERM"));

  let frames = [];
  function replay() {
    while (frames.length > 0) {
      const frame = frames.shift();
      if (frame === "exit") {
        process.stdout.write("", () => process.exit(0));
        break;
      }
      if (frame === "approval" || frame === "interrupt") break;
      if (frame.pauseMs) {
        setTimeout(replay, frame.pauseMs);
        break;
      }
      if (
        config.wideApprovalIds &&
        (frame.id !== undefined || frame.method === "serverRequest/resolved")
      ) {
        const numericId = JSON.stringify(frame).replace(
          /("(?:id|requestId)":)1(?=[,}])/g,
          (_, field) => field + "9223372036854775807",
        );
        process.stdout.write(numericId + "\n");
      } else {
        send(frame);
      }
    }
  }

  // Reports the requested read restriction, as the real server does.
  const restricted = (params) => ({
    activePermissionProfile: {
      id: params.permissions,
      extends: config.extends ?? null,
    },
    runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
    sandbox: { type: "readOnly", networkAccess: false },
    ...config.confirm,
  });

  let initialized = false;
  const rl = createInterface({ input: process.stdin });
  rl.on("close", () => {
    if (mode !== "stop-hang") process.exit(0);
    // Outlive the closed input and SIGTERM; only SIGKILL ends this process.
    setInterval(() => {}, 1000);
  });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Like the real server: no reply to a malformed line.
    }
    if (msg.method === undefined) {
      if (mode === "replay") {
        log(line);
        replay();
        return;
      }
      return;
    }
    if (msg.id === undefined) return;
    log(`${msg.method} ${msg.params?.threadId ?? ""}`);
    if (msg.method === "initialize") {
      initialized = true;
      send({
        id: msg.id,
        result: {
          userAgent: config.userAgent ?? "fake/0.0.0-fake (test)",
          codexHome: config.reportedHome ?? home,
          platformFamily: "unix",
          platformOs: "macos",
        },
      });
      return;
    }
    if (mode === "hang") return;
    if (!initialized) {
      send({ id: msg.id, error: { code: -32600, message: "Not initialized" } });
      return;
    }
    // The effective configuration, empty unless the mode sets one.
    if (msg.method === "config/read" || msg.method === "hooks/list") {
      if (config.configError) send({ id: msg.id, error: config.configError });
      else
        send({
          id: msg.id,
          result:
            msg.method === "config/read"
              ? (config.effectiveConfig ?? {
                  config: {},
                  origins: {},
                  layers: [
                    {
                      name: { type: "sessionFlags" },
                      config: { web_search: "disabled" },
                    },
                    {
                      name: { type: "user", file: join(home, "config.toml") },
                      config: {},
                    },
                  ],
                })
              : (config.hookList ?? { data: [] }),
        });
      return;
    }
    if (mode === "replay") {
      const result = (value) => send({ id: msg.id, result: value });
      switch (msg.method) {
        case "account/read":
          if (config.drop === "account/read") break;
          if (config.exit === "account/read") process.exit(0);
          result(config.account);
          break;
        case "model/list":
          if (config.exit === "model/list") process.exit(0);
          result({ data: [], nextCursor: null });
          break;
        case "thread/resume":
        case "thread/start":
          if (config.resumeError && msg.method === "thread/resume") {
            send({ id: msg.id, error: config.resumeError });
          } else {
            if (config.requestLog) log(JSON.stringify(msg.params));
            result({
              thread: { id: msg.params.threadId ?? config.threadId },
              ...restricted(msg.params),
            });
          }
          break;
        case "turn/start": {
          if (
            config.requirePrompt &&
            msg.params.input[0].text !== config.requirePrompt
          )
            process.exit(1);
          if (config.drop === "turn/start") break;
          if (config.exit === "turn/start") process.exit(0);
          if (config.turnError) {
            send({ id: msg.id, error: config.turnError });
            break;
          }
          frames = [...config.frames];
          const response = JSON.stringify({
            id: msg.id,
            result: { turn: { id: config.turnId } },
          });
          if (config.fragment) {
            process.stdout.write("{bad json}\n");
            send({ method: "unknown/notification", params: {} });
            process.stdout.write(response.slice(0, 10));
            setTimeout(() => {
              process.stdout.write(response.slice(10) + "\n");
              replay();
            }, 10);
          } else {
            process.stdout.write(response + "\n");
            replay();
          }
          break;
        }
        case "turn/interrupt":
          result({});
          replay();
          break;
      }
      return;
    }
    if (mode === "no-openai-auth") {
      // No account, but the provider would not need OpenAI credentials.
      if (msg.method === "account/read") {
        send({
          id: msg.id,
          result: { account: null, requiresOpenaiAuth: false },
        });
      } else if (msg.method === "thread/start") {
        send({
          id: msg.id,
          result: { thread: { id: "fake-thread" }, ...restricted(msg.params) },
        });
      } else if (msg.method === "thread/resume") {
        send({
          id: msg.id,
          result: {
            thread: { id: msg.params.threadId, turns: [] },
            ...restricted(msg.params),
          },
        });
      } else if (msg.method === "turn/start") {
        send({
          id: msg.id,
          result: { turn: { id: "fake-turn", status: "inProgress" } },
        });
      } else {
        send({ id: msg.id, error: { code: -32600, message: "fake" } });
      }
      return;
    }
    send({ id: msg.id, error: { code: -32600, message: "fake" } });
  });
}
