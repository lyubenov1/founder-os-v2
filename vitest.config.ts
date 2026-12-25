import { defaultExclude, defineConfig } from "vitest/config";

const integration = "**/*.integration.test.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          exclude: [...defaultExclude, integration],
        },
      },
      {
        // Needs the test database: `pnpm db:test:up`.
        test: {
          name: "integration",
          include: [integration],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
