import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

function sanitizeTrace(raw: Uint8Array) {
  const clean: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(unzipSync(raw))) {
    // Drop every sidecar, including network, source files and resources. Keep only
    // action timing and protocol names. Even Playwright call logs can quote inputs.
    if (!/^(?:\d+-)?trace\.trace$/.test(name)) continue;
    const events: string[] = [];
    for (const line of strFromU8(content).split("\n").filter(Boolean)) {
      const event = JSON.parse(line) as Record<string, unknown>;
      const { type, callId, pageId } = event;
      if (type === "context-options") {
        const {
          version,
          origin,
          browserName,
          playwrightVersion,
          monotonicTime,
          wallTime,
          sdkLanguage,
        } = event;
        events.push(
          JSON.stringify({
            type,
            version,
            origin,
            browserName,
            playwrightVersion,
            monotonicTime,
            wallTime,
            sdkLanguage,
            options: {},
          }),
        );
      } else if (type === "before") {
        const { startTime, class: channel, method, parentId, stepId } = event;
        events.push(
          JSON.stringify({
            type,
            callId,
            pageId,
            startTime,
            class: channel,
            method,
            parentId,
            stepId,
            params: {},
          }),
        );
      } else if (type === "after") {
        events.push(
          JSON.stringify({
            type,
            callId,
            endTime: event.endTime,
            error: event.error
              ? {
                  name: "Error",
                  message: "Browser action failed. See the test output.",
                }
              : undefined,
          }),
        );
      }
    }
    clean[name] = strToU8(events.join("\n") + "\n");
  }
  if (Object.keys(clean).length === 0)
    throw new Error("Playwright trace contained no action stream.");
  return zipSync(clean, { level: 6 });
}

export function recordBrowserDiagnostics(
  page: Page,
  log: (event: string) => void,
) {
  page.on("pageerror", () => log("browser: uncaught exception"));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning")
      log(`browser: console ${message.type()}`);
  });
  page.on("requestfailed", (request) => {
    // Only the code and the kind of resource: the address can hold user data.
    const code = /^net::ERR_[A-Z0-9_]+$/.exec(
      request.failure()?.errorText ?? "",
    );
    log(
      `browser: ${request.resourceType()} request failed (${code?.[0] ?? "no code"})`,
    );
  });
  page.on("response", (response) => {
    if (response.status() >= 400) log(`browser: HTTP ${response.status()}`);
  });
}

export async function writeDiagnostics(
  info: TestInfo,
  page: Page,
  directory: string,
  log: string[],
  canScreenshot: boolean,
) {
  const output = info.outputPath("sanitized");
  await mkdir(output, { recursive: true });
  const rawTrace = join(directory, "raw-trace.zip");
  try {
    await page.context().tracing.stop({ path: rawTrace });
    await writeFile(
      join(output, "trace.zip"),
      sanitizeTrace(await readFile(rawTrace)),
    );
  } catch {
    log.push("diagnostics: trace capture or sanitization failed");
  }
  if (canScreenshot && !page.isClosed()) {
    try {
      await page.screenshot({
        path: join(output, "page.png"),
        mask: [page.locator("input, textarea, [contenteditable]")],
        animations: "disabled",
        timeout: 5_000,
      });
    } catch {
      log.push("diagnostics: screenshot unavailable");
    }
  }
  const logFile = join(output, "runtime.txt");
  await writeFile(logFile, log.join("\n") + "\n");
}
