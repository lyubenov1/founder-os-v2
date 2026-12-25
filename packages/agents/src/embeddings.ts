import { Agent, request } from "node:http";

/*
 * Local embeddings. Nothing is configured by default, and the only accepted
 * endpoint is on this machine's loopback address.
 */

export interface EmbeddingProfile {
  providerKind: string;
  modelId: string;
  version: string;
  dimension: number;
}

export interface Embedder {
  profile: EmbeddingProfile;
  /** One vector per text, each of the profile's dimension. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  override name = "EmbeddingError";
  constructor(
    readonly reason:
      | "unreachable"
      /** The service answered, but would not embed this input. */
      | "rejected"
      | "invalid_response"
      | "wrong_dimension",
  ) {
    super(reason);
  }
}

/** pgvector stores single-precision values. */
const FLOAT4_MAX = 3.4028234e38;

const isVector = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.every(
    (entry) => typeof entry === "number" && Math.abs(entry) <= FLOAT4_MAX,
  );

export type EmbeddingSetting =
  | { status: "not_configured" }
  | { status: "invalid_configuration" }
  | { status: "configured"; embedder: Embedder };

/** Refuses vectors that are not what the profile promises. */
export async function embedChecked(
  embedder: Embedder,
  texts: readonly string[],
) {
  let vectors: number[][];
  try {
    vectors = await embedder.embed(texts);
  } catch (error) {
    if (error instanceof EmbeddingError) throw error;
    throw new EmbeddingError("unreachable");
  }
  if (
    !Array.isArray(vectors) ||
    vectors.length !== texts.length ||
    !vectors.every(isVector)
  ) {
    throw new EmbeddingError("invalid_response");
  }
  if (vectors.some((v) => v.length !== embedder.profile.dimension)) {
    throw new EmbeddingError("wrong_dimension");
  }
  return vectors;
}

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** A literal loopback address: no name that could resolve elsewhere. */
function loopbackUrl(value: string) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
    !url.username &&
    !url.password
    ? url
    : null;
}

/**
 * The `/v1/embeddings` request shape. `node:http` follows no redirect, and an
 * agent of our own takes no proxy from the environment.
 */
function post(url: URL, body: string) {
  return new Promise<string>((resolve, reject) => {
    const sent = request(
      url,
      {
        method: "POST",
        agent: new Agent(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (response) => {
        const parts: Buffer[] = [];
        let size = 0;
        response.on("data", (part: Buffer) => {
          size += part.length;
          if (size > MAX_RESPONSE_BYTES) sent.destroy(new Error("too large"));
          else parts.push(part);
        });
        response.on("error", reject);
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          // Busy or still loading is worth another try; a redirect is not
          // followed. Other errors are about what was sent.
          if (status === 200) resolve(Buffer.concat(parts).toString("utf8"));
          else if (status >= 400 && ![408, 429, 502, 503, 504].includes(status))
            reject(new EmbeddingError("rejected"));
          else reject(new EmbeddingError("unreachable"));
        });
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

function httpEmbedder(url: URL, profile: EmbeddingProfile): Embedder {
  return {
    profile,
    async embed(texts) {
      const body = await post(
        url,
        JSON.stringify({ model: profile.modelId, input: texts }),
      );
      try {
        const { data } = JSON.parse(body) as {
          data: { index: number; embedding: number[] }[];
        };
        return [...data]
          .sort((a, b) => a.index - b.index)
          .map((entry) => entry.embedding);
      } catch {
        throw new EmbeddingError("invalid_response");
      }
    },
  };
}

export function embeddingSetting(
  env: Record<string, string | undefined>,
): EmbeddingSetting {
  const value = (name: string) => env[`FOUNDEROS_EMBEDDINGS_${name}`]?.trim();
  const endpoint = value("URL");
  if (!endpoint) return { status: "not_configured" };
  const url = loopbackUrl(endpoint);
  const modelId = value("MODEL");
  const dimension = Number(value("DIMENSION"));
  // pgvector holds at most 16,000 dimensions.
  if (
    !url ||
    !modelId ||
    !Number.isInteger(dimension) ||
    dimension < 1 ||
    dimension > 16_000
  ) {
    return { status: "invalid_configuration" };
  }
  return {
    status: "configured",
    embedder: httpEmbedder(url, {
      providerKind: "loopback-http",
      modelId,
      version: value("VERSION") || "unspecified",
      dimension,
    }),
  };
}
