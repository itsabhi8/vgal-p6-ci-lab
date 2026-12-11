// VGAL database test harness. It runs real Postgres (PGlite, WebAssembly) in memory, loads the Supabase emulation
// shim, applies supabase/migrations in order, and runs queries as a chosen user through the same mechanism
// PostgREST uses: SET LOCAL ROLE plus the request.jwt.claims setting. RLS, grants, triggers and constraints all
// apply for real.
// Used by the project's Vitest suites (tests/db/*.test.ts) and by the global db-check.mjs script.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATION_NAME = /^(\d{14})_[a-z0-9_]+\.sql$/;

/** Sorted migration files, plus naming problems (Supabase CLI convention: <14-digit timestamp>_<name>.sql). */
export function listMigrations(dir) {
  if (!fs.existsSync(dir))
    return { files: [], problems: [`migrations folder not found: ${dir}`] };
  const all = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const problems = [];
  const seen = new Map();
  for (const f of all) {
    const m = MIGRATION_NAME.exec(f);
    if (!m) {
      problems.push(`${f}: name must be <YYYYMMDDHHMMSS>_<snake_name>.sql`);
      continue;
    }
    if (seen.has(m[1]))
      problems.push(`${f}: duplicate timestamp with ${seen.get(m[1])}`);
    seen.set(m[1], f);
  }
  return { files: all.map((f) => path.join(dir, f)), problems };
}

/**
 * @param {{ root?: string, migrationsDir?: string, modules?: { PGlite: any, pg_trgm?: any }, shim?: string }} [opts]
 */
export async function createTestDb(opts = {}) {
  const root = opts.root ?? process.cwd();
  const migrationsDir =
    opts.migrationsDir ?? path.join(root, "supabase", "migrations");
  const mods = opts.modules ?? {
    PGlite: (await import("@electric-sql/pglite")).PGlite,
    pg_trgm: (await import("@electric-sql/pglite/contrib/pg_trgm")).pg_trgm,
  };
  const pg = await mods.PGlite.create({
    extensions: mods.pg_trgm ? { pg_trgm: mods.pg_trgm } : {},
  });
  await pg.exec(
    fs.readFileSync(opts.shim ?? path.join(HERE, "supabase-shim.sql"), "utf8"),
  );
  const { files, problems } = listMigrations(migrationsDir);
  const applied = [];
  for (const file of files) {
    const t0 = performance.now();
    try {
      await pg.exec(fs.readFileSync(file, "utf8"));
    } catch (e) {
      const err = new Error(
        `migration ${path.basename(file)} failed: ${e.message}`,
      );
      err.code = e.code;
      err.position = e.position;
      err.file = file;
      await pg.close();
      throw err;
    }
    applied.push({
      file: path.basename(file),
      ms: Math.round(performance.now() - t0),
    });
  }
  return new TestDb(pg, { applied, problems });
}

const ROLLBACK = Symbol("rollback");

export class TestDb {
  constructor(pg, meta) {
    this.pg = pg;
    this.meta = meta;
  }

  /** Superuser query (setup and assertions only; it bypasses RLS). */
  async query(sql, params) {
    return (await this.pg.query(sql, params)).rows;
  }

  /** Superuser multi-statement SQL (simple protocol, no parameters), e.g. fixtures or extra DDL. */
  async exec(sql) {
    await this.pg.exec(sql);
  }

  /** Create a synthetic auth user. The on_auth_user_created trigger adds the profile. */
  async createUser(email, fullName = email.split("@")[0]) {
    const rows = await this.query(
      `insert into auth.users (email, raw_user_meta_data) values ($1, jsonb_build_object('full_name', $2::text)) returning id`,
      [email, fullName],
    );
    return rows[0].id;
  }

  /**
   * Run fn inside one transaction as an API caller.
   * who: a user id (role authenticated), null (role anon) or 'service' (service_role, BYPASSRLS).
   * By default the transaction commits; { rollback: true } discards its effects.
   */
  async as(who, fn, { rollback = false } = {}) {
    const role =
      who === "service" ? "service_role" : who ? "authenticated" : "anon";
    const claims = who && who !== "service" ? { sub: who, role } : { role };
    let out;
    try {
      await this.pg.transaction(async (tx) => {
        await tx.exec(`set local role ${role}`);
        await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify(claims),
        ]);
        const api = {
          query: async (sql, params) => (await tx.query(sql, params)).rows,
          one: async (sql, params) =>
            (await tx.query(sql, params)).rows[0] ?? null,
        };
        out = await fn(api);
        if (rollback) throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    return out;
  }

  async close() {
    await this.pg.close();
  }
}

/** Await a promise that must fail with a Postgres SQLSTATE (e.g. '42501'). Returns the error. */
export async function expectPgError(promise, code) {
  try {
    await promise;
  } catch (e) {
    if (code && e.code !== code)
      throw new Error(`expected SQLSTATE ${code}, got ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error(`expected SQLSTATE ${code}, but the statement succeeded`);
}
