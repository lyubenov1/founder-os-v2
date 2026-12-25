// JSON-RPC over the App Server's stdio, one message per line.
import type { Readable, Writable } from "node:stream";

export type RpcId = string | number | bigint;
export type JsonObject = Record<string, unknown>;

export type InboundMessage =
  | { kind: "response"; id: RpcId; result: unknown }
  | { kind: "error"; id: RpcId | null; error: RpcErrorBody }
  | { kind: "notification"; method: string; params: unknown }
  | { kind: "request"; id: RpcId; method: string; params: unknown };

export type RpcErrorBody = { code: number; message: string; data?: unknown };

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(body: RpcErrorBody) {
    super("Codex returned an RPC error.");
    this.name = "RpcError";
    this.code = body.code;
    this.data = body.data;
  }
}

export class RpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`${method} timed out after ${timeoutMs} ms`);
    this.name = "RpcTimeoutError";
  }
}

export class RpcDisconnectedError extends Error {
  constructor(method: string) {
    super(`connection closed before ${method} completed`);
    this.name = "RpcDisconnectedError";
  }
}

export type RpcClientOptions = {
  input: Readable;
  output: Writable;
  maxLineBytes?: number;
  defaultTimeoutMs?: number;
  onNotification?: (method: string, params: unknown, bytes: number) => void;
  onRequest?: (
    id: RpcId,
    method: string,
    params: unknown,
    bytes: number,
  ) => void;
  onClose?: () => void;
};

type Pending = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export function classifyMessage(value: unknown): InboundMessage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const msg = value as JsonObject;
  const id = msg.id;
  const validId =
    typeof id === "string" ||
    typeof id === "bigint" ||
    (typeof id === "number" && Number.isSafeInteger(id));
  const hasResult = "result" in msg;
  const hasError = "error" in msg;
  // An envelope that mixes request and response members, or carries both a
  // result and an error, is ambiguous and must not settle a pending call.
  if (hasResult && hasError) return null;
  if ("method" in msg && (hasResult || hasError)) return null;
  if (typeof msg.method === "string") {
    if (validId) {
      return { kind: "request", id, method: msg.method, params: msg.params };
    }
    if (id === undefined) {
      return { kind: "notification", method: msg.method, params: msg.params };
    }
    return null;
  }
  if (hasError) {
    if (!isErrorBody(msg.error) || !(validId || id === null)) return null;
    return { kind: "error", id: validId ? id : null, error: msg.error };
  }
  if (hasResult && validId) {
    return { kind: "response", id, result: msg.result };
  }
  return null;
}

function isErrorBody(value: unknown): value is RpcErrorBody {
  if (typeof value !== "object" || value === null) return false;
  const body = value as JsonObject;
  return Number.isInteger(body.code) && typeof body.message === "string";
}

export class RpcClient {
  readonly #output: Writable;
  readonly #options: RpcClientOptions;
  readonly #maxLineBytes: number;
  readonly #defaultTimeoutMs: number;
  readonly #pending = new Map<RpcId, Pending>();
  #buffer = "";
  #bufferBytes = 0;
  #discarding = false;
  #nextId = 1;
  #closed = false;

  constructor(options: RpcClientOptions) {
    this.#options = options;
    this.#output = options.output;
    this.#maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    options.input.setEncoding("utf8");
    options.input.on("data", (chunk: string) => this.#receive(chunk));
    options.input.on("end", () => this.close());
    options.input.on("close", () => this.close());
    options.input.on("error", () => this.close());
    options.output.on("error", () => this.close());
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new RpcDisconnectedError(method));
    }
    const id = this.#nextId++;
    const limit = timeoutMs ?? this.#defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcTimeoutError(method, limit));
      }, limit);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#send(
        params === undefined ? { method, id } : { method, id, params },
      );
    });
  }

  notify(method: string, params?: unknown): void {
    this.#send(params === undefined ? { method } : { method, params });
  }

  respond(id: RpcId, result: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#send({ id, result }, (failure) =>
        failure ? reject(failure) : resolve(),
      );
    });
  }

  #send(
    { id, ...message }: JsonObject,
    callback?: (failure?: Error | null) => void,
  ): void {
    if (this.#closed) {
      callback?.(new RpcDisconnectedError("write"));
      return;
    }
    const serialized =
      typeof id === "bigint"
        ? `{"id":${id.toString()},${JSON.stringify(message).slice(1)}`
        : JSON.stringify({ id, ...message });
    if (
      this.#output.writableLength + Buffer.byteLength(serialized) >
      this.#maxLineBytes
    ) {
      this.close();
      callback?.(new RpcDisconnectedError("write"));
      return;
    }
    this.#output.write(`${serialized}\n`, callback);
  }

  #receive(chunk: string): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const piece = chunk.slice(offset, newline === -1 ? undefined : newline);
      if (!this.#discarding) {
        this.#bufferBytes += Buffer.byteLength(piece);
        if (this.#bufferBytes > this.#maxLineBytes) {
          this.#buffer = "";
          this.#discarding = true;
        } else {
          this.#buffer += piece;
        }
      }
      if (newline === -1) return;
      if (!this.#discarding && this.#buffer.trim() !== "") {
        this.#handleLine(this.#buffer, this.#bufferBytes);
      }
      this.#buffer = "";
      this.#bufferBytes = 0;
      this.#discarding = false;
      offset = newline + 1;
    }
  }

  #handleLine(line: string, bytes: number): void {
    let value: unknown;
    try {
      value = JSON.parse(
        line,
        (_key: string, value: unknown, context?: { source?: string }) => {
          if (typeof value === "number" && !Number.isSafeInteger(value)) {
            const source = context?.source ?? "";
            if (/^-?\d+$/.test(source)) return BigInt(source);
          }
          return value;
        },
      );
    } catch {
      return;
    }
    const message = classifyMessage(value);
    if (message === null) return;
    switch (message.kind) {
      case "notification":
        this.#options.onNotification?.(message.method, message.params, bytes);
        return;
      case "request":
        this.#options.onRequest?.(
          message.id,
          message.method,
          message.params,
          bytes,
        );
        return;
      case "response":
      case "error": {
        const pending =
          message.id === null ? undefined : this.#pending.get(message.id);
        if (pending === undefined || message.id === null) return;
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.kind === "response") pending.resolve(message.result);
        else pending.reject(new RpcError(message.error));
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(new RpcDisconnectedError(pending.method));
    }
    this.#options.onClose?.();
  }
}
