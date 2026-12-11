// Type declarations for db-harness.mjs (shared by the project's Vitest suites and the global db-check script).
// Rows come from arbitrary SQL, so they default to `any` (as in PGlite's own query<T = any>); pass a row type
// where it matters: db.query<{ id: string }>(...).
/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL result rows, by design */
export type Tx = {
  query: <R = any>(sql: string, params?: unknown[]) => Promise<R[]>;
  one: <R = any>(sql: string, params?: unknown[]) => Promise<R | null>;
};
export type Who = string | null | "service";

export declare const MIGRATION_NAME: RegExp;
export declare function listMigrations(dir: string): {
  files: string[];
  problems: string[];
};

export declare class TestDb {
  readonly meta: {
    applied: { file: string; ms: number }[];
    problems: string[];
  };
  query<R = any>(sql: string, params?: unknown[]): Promise<R[]>;
  exec(sql: string): Promise<void>;
  createUser(email: string, fullName?: string): Promise<string>;
  as<T>(
    who: Who,
    fn: (t: Tx) => Promise<T>,
    opts?: { rollback?: boolean },
  ): Promise<T>;
  close(): Promise<void>;
}

export declare function createTestDb(opts?: {
  root?: string;
  migrationsDir?: string;
  modules?: { PGlite: unknown; pg_trgm?: unknown };
  shim?: string;
}): Promise<TestDb>;

export declare function expectPgError(
  promise: Promise<unknown>,
  code?: string,
): Promise<Error & { code?: string }>;
