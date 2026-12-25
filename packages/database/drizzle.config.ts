import { defineConfig } from "drizzle-kit";

// Generation only. Apply migrations with `pnpm db:migrate`, never `drizzle-kit migrate`
// or `drizzle-kit push`: see docs/LOCAL_DEVELOPMENT.md.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
  strict: true,
  verbose: true,
});
