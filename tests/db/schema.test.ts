// Migrations apply cleanly; the resulting schema passes the security/performance lint; the lint itself
// detects each class of mistake (negative tests, so "no findings" is evidence rather than a broken linter).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, listMigrations, type TestDb } from "./db-harness.mjs";
import { lintDatabase, formatFindings } from "./db-lint.mjs";
import path from "node:path";

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db?.close());

describe("migrations", () => {
  it("follow the Supabase naming convention and apply in order", () => {
    const { files, problems } = listMigrations(
      path.join(process.cwd(), "supabase", "migrations"),
    );
    expect(problems).toEqual([]);
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(db.meta.applied.map((a: { file: string }) => a.file)).toEqual(
      files.map((f: string) => path.basename(f)),
    );
  });

  it("create every CRM table with RLS enabled", async () => {
    const rows = await db.query(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' order by 1`,
    );
    const names = rows.map((r: { relname: string }) => r.relname);
    for (const t of [
      "activities",
      "audit_log",
      "companies",
      "contacts",
      "deals",
      "leads",
      "memberships",
      "organizations",
      "pipeline_stages",
      "pipelines",
      "profiles",
    ]) {
      expect(names).toContain(t);
    }
    expect(
      rows.filter((r: { relrowsecurity: boolean }) => !r.relrowsecurity),
    ).toEqual([]);
  });

  it("index every foreign key and the hot query paths", async () => {
    const idx = (
      await db.query(
        `select indexname from pg_indexes where schemaname = 'public'`,
      )
    ).map((r: { indexname: string }) => r.indexname);
    for (const i of [
      "leads_org_created_idx",
      "leads_search_idx",
      "leads_title_trgm_idx",
      "deals_org_stage_idx",
      "memberships_user_id_idx",
      "activities_open_tasks_idx",
    ]) {
      expect(idx).toContain(i);
    }
  });

  it("pass the database lint with zero findings", async () => {
    const findings = await lintDatabase((s: string) => db.query(s));
    expect(findings, formatFindings(findings)).toEqual([]);
  });
});

describe("lint detects insecure schemas (negative tests)", () => {
  let bad: TestDb;
  beforeAll(async () => {
    bad = await createTestDb();
    await bad.exec(`
      create table public.leaky (id int primary key, owner uuid);
      grant all on public.leaky to anon, authenticated;
      create table public.locked (id int primary key);
      alter table public.locked enable row level security;
      grant select on public.locked to authenticated;
      create table public.slow (id int primary key, owner uuid);
      alter table public.slow enable row level security;
      create policy p on public.slow for select using (owner = auth.uid());
      grant select on public.slow to authenticated;
      create table public.child (id int primary key, slow_id int references public.slow (id));
      alter table public.child enable row level security;
      create policy c on public.child for select to authenticated using (true);
      create function public.hijackable() returns int language sql security definer as $$ select 1 $$;
      create function public.mutable_path() returns int language sql as $$ select 1 $$;
      create view public.owner_view as select * from public.slow;
      grant select on public.owner_view to authenticated;
    `);
  });
  afterAll(async () => bad?.close());

  it("reports each rule on the deliberately broken objects", async () => {
    const findings = await lintDatabase((s: string) => bad.query(s));
    const hit = (rule: string, object: string) =>
      findings.some(
        (f: { rule: string; object: string }) =>
          f.rule === rule && f.object.includes(object),
      );
    expect(hit("rls_disabled", "public.leaky")).toBe(true);
    expect(hit("api_role_truncate", "public.leaky")).toBe(true);
    expect(hit("anon_privileges", "public.leaky")).toBe(true);
    expect(hit("rls_no_policies", "public.locked")).toBe(true);
    expect(hit("policy_public_role", "public.slow")).toBe(true);
    expect(hit("auth_initplan", "public.slow")).toBe(true);
    expect(hit("unindexed_fk", "public.child")).toBe(true);
    expect(hit("definer_search_path", "public.hijackable")).toBe(true);
    expect(hit("definer_exposed", "public.hijackable")).toBe(true);
    expect(hit("function_public_execute", "public.hijackable")).toBe(true);
    expect(hit("function_search_path", "public.mutable_path")).toBe(true);
    expect(hit("definer_view", "public.owner_view")).toBe(true);
    // ...and nothing from the CRM schema itself
    expect(
      findings.filter((f: { object: string }) =>
        /public\.(leads|deals|companies|contacts|memberships)\b/.test(f.object),
      ),
    ).toEqual([]);
  });
});
