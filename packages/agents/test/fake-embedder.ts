import type { Embedder } from "../src/embeddings.js";

/** Deterministic: each dimension counts the words of one group of synonyms. */
const GROUPS = [
  ["car", "automobile", "vehicle"],
  ["bird", "pelican", "heron"],
  ["money", "budget", "cost"],
];

export function fakeEmbedder(modelId = "fake"): Embedder {
  return {
    profile: {
      providerKind: "test",
      modelId,
      version: "1",
      dimension: GROUPS.length + 1,
    },
    embed: (texts) =>
      Promise.resolve(
        texts.map((text) => {
          const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
          return [
            ...GROUPS.map(
              (group) => words.filter((word) => group.includes(word)).length,
            ),
            0.1,
          ];
        }),
      ),
  };
}
