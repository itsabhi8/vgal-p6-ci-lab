// CRUD, data validation (constraints), full-text + fuzzy search, filters, keyset pagination and index usage.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectPgError } from "./db-harness.mjs";
import { createOrg, createWorld, seed, type World } from "./fixtures";

let w: World;
let pagOrg: string;
beforeAll(async () => {
  w = await createWorld();
  // A dedicated tenant with 60 leads for search and pagination. Five share one created_at to exercise the id
  // tie-breaker.
  pagOrg = await createOrg(w.db, w.u.manager, "synthetic-paging", [
    [w.u.rep, "sales_rep"],
  ]);
  await seed(
    w.db,
    `insert into public.leads (org_id, owner_id, title, company_name, status, estimated_value, created_at)
     select $1, case when i % 3 = 0 then $2::uuid else $3::uuid end,
            case when i = 7 then 'Discount 50% bundle' when i = 8 then 'Discount 500 bundle' else format('Synthetic lead %s', i) end,
            case when i % 4 = 0 then 'Acme Holdings' else format('Company %s', i) end,
            (array['new','contacted','qualified','unqualified'])[1 + i % 4]::public.lead_status,
            i * 100,
            case when i between 20 and 24 then timestamptz '2026-06-01 12:00:00+00' else timestamptz '2026-01-01 00:00:00+00' + make_interval(hours => i) end
     from generate_series(1, 60) i`,
    [pagOrg, w.u.rep, w.u.manager],
  );
});
afterAll(async () => w?.db.close());

describe("CRUD as a sales rep", () => {
  it("creates, reads, updates and reads back a lead; updated_at moves; the audit log records each step", async () => {
    const lead = await w.db.as(w.u.rep, (t) =>
      t.one(
        `insert into public.leads (org_id, title, email, score) values ($1, 'Synthetic CRUD lead', 'crud@example.test', 40) returning id, owner_id, status, updated_at`,
        [w.orgA],
      ),
    );
    expect(lead!.owner_id).toBe(w.u.rep);
    expect(lead!.status).toBe("new");
    const read = await w.db.as(w.u.rep, (t) =>
      t.one(`select title, score from public.leads where id = $1`, [lead!.id]),
    );
    expect(read).toEqual({ title: "Synthetic CRUD lead", score: 40 });
    const upd = await w.db.as(w.u.rep, (t) =>
      t.one(
        `update public.leads set score = 75, status = 'qualified' where id = $1 returning score, status, updated_at`,
        [lead!.id],
      ),
    );
    expect(upd).toMatchObject({ score: 75, status: "qualified" });
    expect(
      new Date(upd!.updated_at as string).getTime(),
    ).toBeGreaterThanOrEqual(new Date(lead!.updated_at as string).getTime());
    const del = await w.db.as(w.u.manager, (t) =>
      t.query(`delete from public.leads where id = $1 returning id`, [
        lead!.id,
      ]),
    );
    expect(del).toHaveLength(1);
    const audit = await w.db.query(
      `select action from public.audit_log where record_id = $1 order by id`,
      [lead!.id],
    );
    expect(audit.map((a: { action: string }) => a.action)).toEqual([
      "insert",
      "update",
      "delete",
    ]);
  });
});

describe("data validation (database constraints)", () => {
  const bad = (sql: string, params: unknown[]) =>
    expectPgError(
      w.db.as(w.u.manager, (t) => t.query(sql, params)),
      "23514",
    );
  it("rejects out-of-range and malformed values", async () => {
    await bad(
      `insert into public.leads (org_id, title, score) values ($1, 'X', 101)`,
      [w.orgA],
    );
    await bad(
      `insert into public.leads (org_id, title, estimated_value) values ($1, 'X', -1)`,
      [w.orgA],
    );
    await bad(
      `insert into public.leads (org_id, title, email) values ($1, 'X', 'not-an-email')`,
      [w.orgA],
    );
    await bad(`insert into public.leads (org_id, title) values ($1, '')`, [
      w.orgA,
    ]);
    await bad(
      `insert into public.companies (org_id, name, domain) values ($1, 'X', 'not a domain')`,
      [w.orgA],
    );
    await bad(
      `insert into public.contacts (org_id, first_name, phone) values ($1, 'X', 'call me')`,
      [w.orgA],
    );
    await bad(
      `insert into public.deals (org_id, title, pipeline_id, stage_id, currency) values ($1, 'X', $2, $3, 'usd')`,
      [w.orgA, w.pipelineA, w.stagesA["Lead in"]],
    );
    await bad(
      `insert into public.deals (org_id, title, pipeline_id, stage_id, amount) values ($1, 'X', $2, $3, -5)`,
      [w.orgA, w.pipelineA, w.stagesA["Lead in"]],
    );
    await bad(
      `insert into public.activities (org_id, type, subject) values ($1, 'call', 'No target')`,
      [w.orgA],
    );
  });
  it("rejects invalid enums, duplicate slugs and bad slugs", async () => {
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(
          `insert into public.leads (org_id, title, status) values ($1, 'X', 'won')`,
          [w.orgA],
        ),
      ),
      "22P02",
    );
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(`select public.create_organization('Dup', 'synthetic-org-a')`),
      ),
      "23505",
    );
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(`select public.create_organization('Bad', 'Bad Slug!')`),
      ),
      "23514",
    );
  });
});

describe("search and filters (public.search_leads)", () => {
  const search = (args: string, params: unknown[]) =>
    w.db.as(w.u.manager, (t) =>
      t.query(
        `select title, status, owner_id, estimated_value from public.search_leads(${args})`,
        params,
      ),
    );

  it("full-text matches whole words across title, company and email", async () => {
    const r = await w.db.as(w.u.manager, (t) =>
      t.query(`select company_name from public.search_leads($1, 'acme')`, [
        pagOrg,
      ]),
    );
    expect(r.length).toBe(15); // i % 4 = 0 → 15 of 60
    expect(r.every((x) => x.company_name === "Acme Holdings")).toBe(true);
  });
  it("fuzzy (substring) matches partial words", async () => {
    expect(
      (await search(`$1, 'Synthetic lead 4'`, [pagOrg]))
        .map((x) => x.title)
        .sort(),
    ).toContain("Synthetic lead 4");
    expect(
      (await search(`$1, 'ead 5'`, [pagOrg])).map((x) => x.title),
    ).toContain("Synthetic lead 5");
  });
  it("treats LIKE wildcards in user input literally", async () => {
    // A bare "%" must match only titles containing a literal percent sign, not every row.
    expect((await search(`$1, '%'`, [pagOrg])).map((x) => x.title)).toEqual([
      "Discount 50% bundle",
    ]);
    // "_" must not act as a single-character wildcard.
    expect(await search(`$1, 'Discount _0'`, [pagOrg])).toEqual([]);
    // "50%" finds the literal title; "Discount 500" is not matched by a wildcard expansion.
    const r = (await search(`$1, '50%', p_limit => 100`, [pagOrg])).map(
      (x) => x.title,
    );
    expect(r).toContain("Discount 50% bundle");
    expect(r).not.toContain("Discount 500 bundle");
  });
  it("filters by status list, owner and minimum value, combined", async () => {
    const byStatus = await search(
      `$1, p_status => '{qualified,unqualified}', p_limit => 100`,
      [pagOrg],
    );
    expect(byStatus.length).toBe(30);
    expect(new Set(byStatus.map((x) => x.status))).toEqual(
      new Set(["qualified", "unqualified"]),
    );
    const byOwner = await search(`$1, p_owner => $2, p_limit => 100`, [
      pagOrg,
      w.u.rep,
    ]);
    expect(byOwner.length).toBe(20);
    const combined = await search(
      `$1, p_status => '{new}', p_owner => $2, p_min_value => 3000, p_limit => 100`,
      [pagOrg, w.u.manager],
    );
    expect(
      combined.every(
        (x) =>
          x.status === "new" &&
          x.owner_id === w.u.manager &&
          Number(x.estimated_value) >= 3000,
      ),
    ).toBe(true);
    // new ⇔ i % 4 = 0; manager-owned ⇔ i % 3 ≠ 0; value ≥ 3000 ⇔ i ≥ 30 → i ∈ {32, 40, 44, 52, 56}
    expect(combined.length).toBe(5);
  });
});

describe("keyset pagination", () => {
  it("walks 60 rows in pages of 25 with no gaps, no duplicates and stable order (ties broken by id)", async () => {
    const pages: { id: string; created_at: string }[][] = [];
    let after: [string | null, string | null] = [null, null];
    for (let i = 0; i < 5; i++) {
      const page = await w.db.as(w.u.manager, (t) =>
        t.query(
          `select id, to_jsonb(l) ->> 'created_at' as created_at from public.search_leads($1, p_after_created => $2::timestamptz, p_after_id => $3, p_limit => 25) l`,
          [pagOrg, after[0], after[1]],
        ),
      );
      if (!page.length) break;
      pages.push(page as { id: string; created_at: string }[]);
      const last = page[page.length - 1];
      after = [last.created_at as string, last.id as string];
    }
    expect(pages.map((p) => p.length)).toEqual([25, 25, 10]);
    const ids = pages.flat().map((r) => r.id);
    expect(new Set(ids).size).toBe(60);
    const all = await w.db.query(
      `select id from public.leads where org_id = $1 order by created_at desc, id desc`,
      [pagOrg],
    );
    expect(ids).toEqual(all.map((r: { id: string }) => r.id));
  });
  it("clamps the page size to 1..101", async () => {
    const big = await w.db.as(w.u.manager, (t) =>
      t.query(`select id from public.search_leads($1, p_limit => 5000)`, [
        pagOrg,
      ]),
    );
    expect(big.length).toBe(60);
    const zero = await w.db.as(w.u.manager, (t) =>
      t.query(`select id from public.search_leads($1, p_limit => 0)`, [pagOrg]),
    );
    expect(zero.length).toBe(1);
  });
});

describe("index usage (planner with sequential scans disabled)", () => {
  const plan = async (sql: string, params: unknown[]) => {
    await w.db.query(`set enable_seqscan = off`);
    try {
      return (await w.db.query(`explain ${sql}`, params))
        .map((r: Record<string, string>) => r["QUERY PLAN"])
        .join("\n");
    } finally {
      await w.db.query(`reset enable_seqscan`);
    }
  };
  it("tenant listing uses the (org_id, created_at, id) index", async () => {
    expect(
      await plan(
        `select id from public.leads where org_id = '${pagOrg}' order by created_at desc, id desc limit 25`,
        [],
      ),
    ).toMatch(/leads_org_created_idx/);
  });
  it("full-text search uses the GIN tsvector index", async () => {
    expect(
      await plan(
        `select id from public.leads where search @@ websearch_to_tsquery('simple', 'acme')`,
        [],
      ),
    ).toMatch(/leads_search_idx/);
  });
  it("substring search uses the trigram index", async () => {
    expect(
      await plan(
        `select id from public.leads where title ilike '%bundle%'`,
        [],
      ),
    ).toMatch(/leads_title_trgm_idx/);
  });
});
