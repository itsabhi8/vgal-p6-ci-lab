// Cross-tenant isolation and attack scenarios: users of tenant B (or nobody) attack tenant A.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectPgError } from "./db-harness.mjs";
import { createWorld, seed, type World } from "./fixtures";

let w: World;
let leadA: string,
  companyA: string,
  dealA: string,
  leadB: string,
  companyB: string,
  dealB: string;

beforeAll(async () => {
  w = await createWorld();
  const mk = async (
    org: string,
    owner: string,
    stage: string,
    pipeline: string,
  ) => {
    const [lead] = await seed(
      w.db,
      `insert into public.leads (org_id, owner_id, title, company_name) values ($1, $2, 'Isolation lead', 'Isolation Co') returning id`,
      [org, owner],
    );
    const [company] = await seed(
      w.db,
      `insert into public.companies (org_id, owner_id, name) values ($1, $2, 'Isolation Co') returning id`,
      [org, owner],
    );
    const [deal] = await seed(
      w.db,
      `insert into public.deals (org_id, owner_id, title, pipeline_id, stage_id, amount) values ($1, $2, 'Isolation deal', $3, $4, 1000) returning id`,
      [org, owner, pipeline, stage],
    );
    await seed(
      w.db,
      `insert into public.activities (org_id, actor_id, type, subject, lead_id) values ($1, $2, 'call', 'Isolation call', $3)`,
      [org, owner, lead.id],
    );
    return [lead.id, company.id, deal.id] as string[];
  };
  [leadA, companyA, dealA] = await mk(
    w.orgA,
    w.u.rep,
    w.stagesA["Lead in"],
    w.pipelineA,
  );
  [leadB, companyB, dealB] = await mk(
    w.orgB,
    w.u.repB,
    w.stagesB["Lead in"],
    w.pipelineB,
  );
});
afterAll(async () => w?.db.close());

describe("reads across tenants", () => {
  it("tenant B sees zero rows of tenant A in every table, view and list function", async () => {
    for (const table of [
      "organizations",
      "memberships",
      "companies",
      "contacts",
      "leads",
      "deals",
      "pipelines",
      "pipeline_stages",
      "activities",
      "audit_log",
      "pipeline_summary",
      "lead_funnel",
    ]) {
      const col = table === "organizations" ? "id" : "org_id";
      const r = await w.db.as(w.u.ownerB, (t) =>
        t.one(
          `select count(*)::int as n from public.${table} where ${col} = $1`,
          [w.orgA],
        ),
      );
      expect(r!.n, table).toBe(0);
    }
    expect(
      await w.db.as(w.u.repB, (t) =>
        t.query(`select id from public.search_leads($1)`, [w.orgA]),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.repB, (t) =>
        t.query(`select id from public.search_companies($1)`, [w.orgA]),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.repB, (t) =>
        t.query(`select id from public.list_deals($1)`, [w.orgA]),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.repB, (t) =>
        t.query(`select id from public.leads where id = $1`, [leadA]),
      ),
    ).toEqual([]);
  });

  it("dashboard metrics refuse non-members instead of returning empty numbers", async () => {
    await expectPgError(
      w.db.as(w.u.repB, (t) =>
        t.query(
          `select public.dashboard_metrics($1, now() - interval '30 days', now())`,
          [w.orgA],
        ),
      ),
      "42501",
    );
  });

  it("signed-out callers (anon) are refused on tables, views and functions", async () => {
    await expectPgError(
      w.db.as(null, (t) => t.query(`select * from public.leads`)),
      "42501",
    );
    await expectPgError(
      w.db.as(null, (t) => t.query(`select * from public.pipeline_summary`)),
      "42501",
    );
    await expectPgError(
      w.db.as(null, (t) =>
        t.query(`select * from public.search_leads($1)`, [w.orgA]),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as(null, (t) => t.query(`select * from public.profiles`)),
      "42501",
    );
  });

  it("a forged org id in a search returns nothing, and SQL in search text is inert", async () => {
    const r = await w.db.as(w.u.rep, (t) =>
      t.query(`select id from public.search_leads($1, $2)`, [
        w.orgA,
        `'; drop table public.leads; --`,
      ]),
    );
    expect(r).toEqual([]);
    expect(
      (await w.db.query(`select count(*)::int as n from public.leads`))[0].n,
    ).toBeGreaterThan(0);
  });
});

describe("writes across tenants", () => {
  it("tenant B cannot insert into tenant A", async () => {
    await expectPgError(
      w.db.as(w.u.repB, (t) =>
        t.query(
          `insert into public.leads (org_id, title) values ($1, 'Injected')`,
          [w.orgA],
        ),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as(w.u.ownerB, (t) =>
        t.query(
          `insert into public.memberships (org_id, user_id, role) values ($1, $2, 'owner')`,
          [w.orgA, w.u.ownerB],
        ),
      ),
      "42501",
    );
  });

  it("tenant B cannot update or delete tenant A rows, even with known ids", async () => {
    expect(
      await w.db.as(w.u.ownerB, (t) =>
        t.query(
          `update public.leads set title = 'Hijacked' where id = $1 returning id`,
          [leadA],
        ),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.ownerB, (t) =>
        t.query(`delete from public.deals where id = $1 returning id`, [dealA]),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.ownerB, (t) =>
        t.query(`delete from public.companies where id = $1 returning id`, [
          companyA,
        ]),
      ),
    ).toEqual([]);
    expect(
      await w.db.as(w.u.ownerB, (t) =>
        t.query(
          `update public.organizations set name = 'Hijacked' where id = $1 returning id`,
          [w.orgA],
        ),
      ),
    ).toEqual([]);
    expect(
      (
        await w.db.query(`select title from public.leads where id = $1`, [
          leadA,
        ])
      )[0].title,
    ).toBe("Isolation lead");
  });

  it("rows cannot be moved to another tenant", async () => {
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(`update public.leads set org_id = $2 where id = $1`, [
          leadA,
          w.orgB,
        ]),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as("service", (t) =>
        t.query(`update public.deals set org_id = $2 where id = $1`, [
          dealA,
          w.orgB,
        ]),
      ),
      "42501",
    );
  });

  it("composite foreign keys block references to another tenant's records", async () => {
    const asManager = (sql: string, params: unknown[]) =>
      w.db.as(w.u.manager, (t) => t.query(sql, params));
    await expectPgError(
      asManager(
        `insert into public.deals (org_id, title, pipeline_id, stage_id, company_id) values ($1, 'X', $2, $3, $4)`,
        [w.orgA, w.pipelineA, w.stagesA["Lead in"], companyB],
      ),
      "23503",
    );
    await expectPgError(
      asManager(
        `insert into public.deals (org_id, title, pipeline_id, stage_id) values ($1, 'X', $2, $3)`,
        [w.orgA, w.pipelineB, w.stagesB["Lead in"]],
      ),
      "23503",
    );
    await expectPgError(
      asManager(
        `insert into public.activities (org_id, type, subject, lead_id) values ($1, 'call', 'X', $2)`,
        [w.orgA, leadB],
      ),
      "23503",
    );
    await expectPgError(
      asManager(`update public.deals set stage_id = $2 where id = $1`, [
        dealA,
        w.stagesB["Won"],
      ]),
      "23503",
    );
    await expectPgError(
      asManager(
        `insert into public.contacts (org_id, first_name, company_id) values ($1, 'X', $2)`,
        [w.orgA, companyB],
      ),
      "23503",
    );
  });

  it("records cannot be assigned to users outside the organization", async () => {
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(`update public.leads set owner_id = $2 where id = $1`, [
          leadA,
          w.u.repB,
        ]),
      ),
      "23514",
    );
  });

  it("RPCs cannot operate on another tenant's records", async () => {
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(`select public.convert_lead($1)`, [leadB]),
      ),
      "P0002",
    );
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(`select public.move_deal_stage($1, $2)`, [
          dealB,
          w.stagesB["Won"],
        ]),
      ),
      "P0002",
    );
    expect(
      (
        await w.db.query(`select status from public.leads where id = $1`, [
          leadB,
        ])
      )[0].status,
    ).toBe("new");
  });

  it("API roles cannot TRUNCATE (which would bypass RLS)", async () => {
    await expectPgError(
      w.db.as(w.u.owner, (t) => t.query(`truncate public.leads`)),
      "42501",
    );
    await expectPgError(
      w.db.as(null, (t) => t.query(`truncate public.leads`)),
      "42501",
    );
  });

  it("API roles cannot reach the private helper schema directly", async () => {
    await expectPgError(
      w.db.as(null, (t) => t.query(`select private.user_org_ids()`)),
      "42501",
    );
  });

  it("the service role bypasses RLS (server-side only; never ship its key to clients)", async () => {
    const r = await w.db.as("service", (t) =>
      t.one(
        `select count(distinct org_id)::int as n from public.leads where id = any($1::uuid[])`,
        [`{${leadA},${leadB}}`],
      ),
    );
    expect(r!.n).toBe(2);
  });
});
