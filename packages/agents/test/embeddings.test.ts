import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchHit } from "../src/documents.js";
import { embedChecked, embeddingSetting } from "../src/embeddings.js";
import { fuse } from "../src/semantic-search.js";

let server: Server | undefined;
afterEach(() => server?.close());

async function serve(status: number, body: unknown, location?: string) {
  server = createServer((_request, response) => {
    response.writeHead(status, location ? { location } : {});
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const setting = embeddingSetting({
    FOUNDEROS_EMBEDDINGS_URL: `http://127.0.0.1:${port}/v1/embeddings`,
    FOUNDEROS_EMBEDDINGS_MODEL: "fake",
    FOUNDEROS_EMBEDDINGS_DIMENSION: "2",
  });
  if (setting.status !== "configured") throw new Error(setting.status);
  return setting.embedder;
}

describe("embedding settings", () => {
  it("is off by default and accepts only a loopback address", () => {
    expect(embeddingSetting({})).toEqual({ status: "not_configured" });
    for (const url of [
      "https://127.0.0.1/v1/embeddings",
      "http://localhost/v1/embeddings",
      "http://example.com/v1/embeddings",
      "http://user:pass@127.0.0.1/",
      "nonsense",
    ]) {
      expect(
        embeddingSetting({
          FOUNDEROS_EMBEDDINGS_URL: url,
          FOUNDEROS_EMBEDDINGS_MODEL: "fake",
          FOUNDEROS_EMBEDDINGS_DIMENSION: "2",
        }),
      ).toEqual({ status: "invalid_configuration" });
    }
  });

  it("orders vectors by index and checks their size", async () => {
    const embedder = await serve(200, {
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
    });
    await expect(embedChecked(embedder, ["a", "b"])).resolves.toEqual([
      [1, 0],
      [0, 1],
    ]);
    server!.close();
    const wrong = await serve(200, { data: [{ index: 0, embedding: [1] }] });
    await expect(embedChecked(wrong, ["a"])).rejects.toMatchObject({
      reason: "wrong_dimension",
    });
  });

  it("does not follow a redirect", async () => {
    const embedder = await serve(307, {}, "http://example.com/");
    await expect(embedChecked(embedder, ["a"])).rejects.toMatchObject({
      reason: "unreachable",
    });
  });
});

describe("fusion", () => {
  const hit = (documentId: string, ordinal: number, start: number) =>
    ({
      documentId,
      ordinal,
      start,
      end: start + 6,
      text: "abcdefghij".slice(start, start + 6),
      score: 0,
    }) as SearchHit;

  it("adds both ranks and joins neighbouring chunks", () => {
    const merged = fuse(
      [hit("a", 0, 0), hit("b", 0, 0)],
      [hit("b", 0, 0), hit("a", 1, 4), hit("a", 3, 0)],
    );
    expect(merged.map((h) => [h.documentId, h.ordinal])).toEqual([
      ["b", 0],
      ["a", 0],
      ["a", 3],
    ]);
    expect(merged[1]).toMatchObject({
      start: 0,
      end: 10,
      text: "abcdefghij",
      by: ["text", "meaning"],
    });
  });
});

describe("unusable answers", () => {
  it("are an embedding error, whatever their shape", async () => {
    for (const body of [
      null,
      {},
      { data: null },
      { data: [null] },
      { data: [{ index: 0 }] },
      { data: [{ index: 0, embedding: null }] },
      { data: [{ index: 0, embedding: "ab" }] },
      { data: [{ index: 0, embedding: { length: 2 } }] },
      { data: [{ index: 0, embedding: [1, null] }] },
      { data: [{ index: 0, embedding: [1, "2"] }] },
      { data: [{ index: 0, embedding: [1, 1e39] }] },
    ]) {
      const embedder = await serve(200, body);
      await expect(embedChecked(embedder, ["a"])).rejects.toMatchObject({
        name: "EmbeddingError",
        reason: "invalid_response",
      });
      server!.close();
    }
  });

  it("tells a refused input from a service that is away", async () => {
    for (const [status, reason] of [
      [400, "rejected"],
      [413, "rejected"],
      [500, "rejected"],
      [503, "unreachable"],
      [429, "unreachable"],
    ] as const) {
      const embedder = await serve(status, {});
      await expect(embedChecked(embedder, ["a"])).rejects.toMatchObject({
        reason,
      });
      server!.close();
    }
  });
});
