import type { LoginRole } from './roles.js';

// Remembers which D17 login role each Drizzle database object logs in as, so
// the tenant-context helper can refuse a context that the role must never
// carry (all-tenant scope outside the app_api_hq pool, D3). Only
// createDatabaseClients() registers databases.

const roles = new WeakMap<object, LoginRole>();

export function registerDatabaseRole(database: object, role: LoginRole): void {
  roles.set(database, role);
}

export function databaseRole(database: object): LoginRole | undefined {
  return roles.get(database);
}
