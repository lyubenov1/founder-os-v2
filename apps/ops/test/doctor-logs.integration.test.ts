import { exec } from "node:child_process";
import { promisify } from "node:util";
import { requireRuntime } from "@founderos/database/runtime";
import { afterEach, expect, it, vi } from "vitest";
import { describeDatabaseError } from "../src/doctor.js";

afterEach(() => vi.unstubAllEnvs());

it("advises a log command that reaches the verified daemon despite DOCKER_HOST", async () => {
  vi.stubEnv("DOCKER_HOST", "unix:///nonexistent/founderos-docker.sock");
  const container = await (await requireRuntime()).container("test");
  const { action } = describeDatabaseError({ code: "XX000" }, container);
  const command = action.slice(action.indexOf("docker --host"));
  const { stdout, stderr } = await promisify(exec)(command);
  expect(stdout + stderr).toMatch(/database system is ready/);
  // The same inherited selector defeats the command without the pin.
  await expect(
    promisify(exec)(`docker logs ${container.id}`),
  ).rejects.toThrow();
});
