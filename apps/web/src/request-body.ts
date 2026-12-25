/**
 * The bytes of a JSON request, or undefined when it is of another type, has no
 * body or is larger than `maxBytes`. The caller decodes and validates them.
 */
export async function readJsonBytes(request: Request, maxBytes: number) {
  const type = request.headers.get("content-type")?.split(";")[0];
  if (type?.trim().toLowerCase() !== "application/json") return undefined;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes || !request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBytes) return undefined;
      chunks.push(value);
    }
  } finally {
    // Don't wait for cancellation of a stream branch owned by the web framework.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
