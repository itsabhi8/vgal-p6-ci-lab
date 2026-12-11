// VGAL database security and performance lint. It inspects the live catalog after migrations have been applied.
// Rules mirror the Supabase advisors (rls_disabled_in_public, auth_rls_initplan, function_search_path_mutable,
// security_definer_view, unindexed_foreign_keys, ...) plus VGAL rules (no TRUNCATE for API roles, no anon
// access unless acknowledged).
// Usage: const findings = await lintDatabase((sql) => db.query(sql).then((r) => r.rows), { schemas: ['public'] });
// Acknowledge an intentional exception with a COMMENT on the object starting with a marker:
//   vgal:definer-rpc   SECURITY DEFINER function in an exposed schema (must check auth itself)
//   vgal:public-read   table or view readable by anon
//   vgal:no-policies   RLS-enabled table that is deliberately deny-all for API roles

export const RULES = {
  rls_disabled: "error",
  rls_no_policies: "warn",
  policy_public_role: "warn",
  auth_initplan: "warn",
  definer_search_path: "error",
  function_search_path: "warn",
  definer_exposed: "error",
  definer_view: "error",
  api_role_truncate: "error",
  anon_privileges: "warn",
  function_public_execute: "warn",
  unindexed_fk: "warn",
  extension_in_public: "warn",
};

const lit = (list) =>
  list.map((s) => `'${String(s).replace(/'/g, "''")}'`).join(", ");

export async function lintDatabase(query, { schemas = ["public"] } = {}) {
  const S = lit(schemas);
  const findings = [];
  const add = (rule, object, message) =>
    findings.push({ rule, level: RULES[rule], object, message });

  const tables = await query(`
    select n.nspname as schema, c.relname as name, c.relrowsecurity as rls, c.relkind,
      obj_description(c.oid, 'pg_class') as comment,
      (select count(*) from pg_policy p where p.polrelid = c.oid)::int as policies,
      has_table_privilege('anon', c.oid, 'select') as anon_select,
      has_table_privilege('anon', c.oid, 'insert') or has_table_privilege('anon', c.oid, 'update')
        or has_table_privilege('anon', c.oid, 'delete') as anon_write,
      has_table_privilege('authenticated', c.oid, 'select') as auth_select,
      has_table_privilege('anon', c.oid, 'truncate') or has_table_privilege('authenticated', c.oid, 'truncate') as truncate,
      has_table_privilege('anon', c.oid, 'trigger') or has_table_privilege('authenticated', c.oid, 'trigger')
        or has_table_privilege('anon', c.oid, 'references') or has_table_privilege('authenticated', c.oid, 'references') as extra
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in (${S}) and c.relkind in ('r', 'p', 'v', 'm')`);
  for (const t of tables) {
    const obj = `${t.schema}.${t.name}`;
    const ack = (m) => (t.comment ?? "").startsWith(m);
    if (t.relkind === "r" || t.relkind === "p") {
      if (!t.rls)
        add(
          "rls_disabled",
          obj,
          "RLS is disabled on a table in an exposed schema: every row is reachable through the Data API",
        );
      else if (t.policies === 0 && t.auth_select && !ack("vgal:no-policies"))
        add(
          "rls_no_policies",
          obj,
          "RLS is enabled but there are no policies (deny-all). Add policies, or mark it with COMMENT vgal:no-policies",
        );
      if (t.truncate || t.extra)
        add(
          "api_role_truncate",
          obj,
          "anon/authenticated hold TRUNCATE, TRIGGER or REFERENCES. TRUNCATE bypasses RLS. Revoke all, then grant only select/insert/update/delete",
        );
    }
    if (t.relkind === "v" || t.relkind === "m") {
      const opts = await query(
        `select reloptions from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = '${t.schema}' and c.relname = '${t.name}'`,
      );
      const invoker = (opts[0]?.reloptions ?? []).some((o) =>
        /^security_invoker=(true|on|1)$/i.test(o),
      );
      if (!invoker && (t.auth_select || t.anon_select))
        add(
          "definer_view",
          obj,
          "View runs with its owner's privileges and bypasses RLS. Create it WITH (security_invoker = true)",
        );
    }
    if ((t.anon_select || t.anon_write) && !ack("vgal:public-read"))
      add(
        "anon_privileges",
        obj,
        `anon (signed-out visitors) can ${t.anon_write ? "write" : "read"} this relation. Revoke, or mark it with COMMENT vgal:public-read`,
      );
  }

  const policies = await query(`
    select schemaname as schema, tablename as name, policyname, roles::text as roles, qual, with_check
    from pg_policies where schemaname in (${S})`);
  for (const p of policies) {
    const obj = `${p.schema}.${p.name} policy "${p.policyname}"`;
    if (/\{public\}/.test(p.roles))
      add(
        "policy_public_role",
        obj,
        "Policy applies to PUBLIC. Add TO authenticated (or anon) so the planner can skip it for other roles",
      );
    const text = `${p.qual ?? ""} ${p.with_check ?? ""}`;
    const calls = text.match(/auth\.(uid|jwt|role)\(\)/g) ?? [];
    const wrapped =
      text.match(/\(\s*SELECT\s+auth\.(uid|jwt|role)\(\)/gi) ?? [];
    if (calls.length > wrapped.length)
      add(
        "auth_initplan",
        obj,
        "auth.uid()/auth.jwt() are called per row. Wrap them as (select auth.uid()) so they are evaluated once per statement",
      );
  }

  const funcs = await query(`
    select n.nspname as schema, p.proname as name, pg_get_function_identity_arguments(p.oid) as args, p.prosecdef as definer,
      p.proconfig as config, obj_description(p.oid, 'pg_proc') as comment, p.prokind,
      has_function_privilege('anon', p.oid, 'execute') as anon_exec,
      has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
      exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    left join pg_depend d on d.objid = p.oid and d.deptype = 'e'
    where n.nspname not in ('pg_catalog', 'information_schema', 'auth', 'extensions', 'storage', 'realtime', 'graphql', 'graphql_public', 'vault', 'pgsodium', 'net', 'supabase_functions', 'cron')
      and n.nspname not like 'pg_%' and d.objid is null and p.prokind in ('f', 'p')`);
  const exposed = new Set(schemas);
  for (const f of funcs) {
    const obj = `${f.schema}.${f.name}(${f.args})`;
    const hasPath = (f.config ?? []).some((c) => c.startsWith("search_path="));
    if (f.definer && !hasPath)
      add(
        "definer_search_path",
        obj,
        "SECURITY DEFINER function without a fixed search_path can be hijacked. Add SET search_path = ''",
      );
    if (!f.definer && !hasPath && exposed.has(f.schema))
      add(
        "function_search_path",
        obj,
        "Function has a mutable search_path. Add SET search_path = ''",
      );
    if (
      f.definer &&
      exposed.has(f.schema) &&
      (f.anon_exec || f.auth_exec) &&
      !(f.comment ?? "").startsWith("vgal:definer-rpc")
    ) {
      add(
        "definer_exposed",
        obj,
        "SECURITY DEFINER function callable through the Data API bypasses RLS. Move it to a private schema, or check auth inside and mark it with COMMENT vgal:definer-rpc",
      );
    }
    if (
      exposed.has(f.schema) &&
      (f.public_exec || f.anon_exec) &&
      !(f.comment ?? "").includes("vgal:public-read")
    ) {
      add(
        "function_public_execute",
        obj,
        "PUBLIC/anon can execute this function (Postgres grants EXECUTE to PUBLIC by default). REVOKE ALL ... FROM public, anon",
      );
    }
  }

  const fks = await query(`
    select n.nspname as schema, c.relname as name, con.conname, con.conkey::int[] as cols,
      exists (
        select 1 from pg_index i where i.indrelid = con.conrelid
          and (i.indkey::int2[])[0:cardinality(con.conkey) - 1]::int[] @> con.conkey::int[]
          and (i.indkey::int2[])[0:cardinality(con.conkey) - 1]::int[] <@ con.conkey::int[]
      ) as indexed
    from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
    where con.contype = 'f' and n.nspname in (${S})`);
  for (const k of fks)
    if (!k.indexed)
      add(
        "unindexed_fk",
        `${k.schema}.${k.name} ${k.conname}`,
        "Foreign key columns have no leading index: slow joins, cascades and RLS filters",
      );

  const ext = await query(
    `select e.extname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = 'public' and e.extname <> 'plpgsql'`,
  );
  for (const e of ext)
    add(
      "extension_in_public",
      e.extname,
      "Extension installed in public. Install it in the extensions schema",
    );

  return findings;
}

export function formatFindings(findings) {
  if (!findings.length) return "No findings.";
  return findings
    .sort((a, b) =>
      a.level === b.level
        ? a.rule.localeCompare(b.rule)
        : a.level === "error"
          ? -1
          : 1,
    )
    .map(
      (f) =>
        `${f.level.toUpperCase().padEnd(5)} ${f.rule.padEnd(24)} ${f.object}\n      ${f.message}`,
    )
    .join("\n");
}
