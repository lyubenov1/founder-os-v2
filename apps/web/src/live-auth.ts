import {
  createDatabase,
  createPool,
  loadDatabaseConfig,
  type Database,
} from "@founderos/database/connection";
import {
  createOwnerStore,
  localWebConfig,
  type OwnerStore,
} from "@founderos/security";
import { createAuthRoutes } from "./auth-routes";

let database: Database | undefined;
let store: OwnerStore | undefined;

export function webDatabase() {
  database ??= createDatabase(
    createPool(loadDatabaseConfig(), {
      applicationName: "founderos-web",
      onIdleError: () =>
        console.error("FounderOS web: idle database connection closed."),
    }),
  );
  return database;
}

export function webOwnerStore() {
  store ??= createOwnerStore(webDatabase());
  return store;
}

export const authRoutes = createAuthRoutes(localWebConfig(), webOwnerStore);
