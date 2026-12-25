import { describe, expect, it } from "vitest";
import {
  DatabaseConfigError,
  describeDatabase,
  loadDatabaseConfig,
} from "../src/config.js";

const password = "local-only-password-0123456789";

describe("loadDatabaseConfig", () => {
  it("applies loopback defaults and selects the instance port", () => {
    const env = { FOUNDEROS_DB_PASSWORD: password };
    expect(loadDatabaseConfig(env)).toEqual({
      host: "127.0.0.1",
      port: 55400,
      user: "founderos",
      password,
      database: "founderos",
    });
    expect(loadDatabaseConfig(env, "test").port).toBe(55500);
  });

  it("reads per-worktree ports and treats empty values as unset", () => {
    const config = loadDatabaseConfig({
      FOUNDEROS_DB_PASSWORD: password,
      FOUNDEROS_DB_PORT: "55402",
      FOUNDEROS_TEST_DB_PORT: "55502",
      FOUNDEROS_DB_NAME: "",
    });
    expect(config.port).toBe(55402);
    expect(config.database).toBe("founderos");
  });

  it.each(["db.example.com", "0.0.0.0", "192.168.1.10"])(
    "rejects the non-loopback host %s",
    (host) => {
      expect(() =>
        loadDatabaseConfig({
          FOUNDEROS_DB_PASSWORD: password,
          FOUNDEROS_DB_HOST: host,
        }),
      ).toThrow(/FOUNDEROS_DB_HOST must be a loopback host/);
    },
  );

  it("requires a password", () => {
    expect(() => loadDatabaseConfig({})).toThrow(DatabaseConfigError);
    expect(() => loadDatabaseConfig({})).toThrow(
      /FOUNDEROS_DB_PASSWORD is required$/,
    );
  });

  it("never echoes setting values in errors", () => {
    const short = "short-secret";
    let message = "";
    try {
      loadDatabaseConfig({
        FOUNDEROS_DB_PASSWORD: short,
        FOUNDEROS_DB_PORT: "80",
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/FOUNDEROS_DB_PASSWORD/);
    expect(message).toMatch(/FOUNDEROS_DB_PORT/);
    expect(message).not.toContain(short);
  });
});

describe("describeDatabase", () => {
  it("omits the password", () => {
    const config = loadDatabaseConfig({ FOUNDEROS_DB_PASSWORD: password });
    expect(describeDatabase(config)).toBe(
      "postgresql://founderos@127.0.0.1:55400/founderos",
    );
    expect(describeDatabase({ ...config, host: "::1" })).toBe(
      "postgresql://founderos@[::1]:55400/founderos",
    );
  });
});
