// Sales pipeline, lead conversion, activity tracking and reporting (views + dashboard RPC) with exact numbers.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectPgError } from "./db-harness.mjs";
import {
  createOrg,
  createWorld,
  defaultPipeline,
  seed,
  stagesOf,
  type World,
} from "./fixtures";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => w?.db.close());

describe("pipeline", () => {
  it("every new organization gets a default pipeline with six ordered stages", async () => {
    const stages = await w.db.query(
      `select name, position, probability, kind from public.pipeline_stages where pipeline_id = $1 order by position`,
      [w.pipelineA],
    );
    expect(stages.map((s: { name: string }) => s.name)).toEqual([
      "Lead in",
      "Qualified",
      "Proposal",
      "Negotiation",
      "Won",
      "Lost",
    ]);
    expect(stages.map((s: { probability: number }) => s.probability)).toEqual([
      10, 25, 50, 75, 100, 0,
    ]);
  });

  it("moving a deal to Won stamps closed_at and logs a stage-change activity; reopening clears closed_at", async () => {
    const deal = await w.db.as(w.u.rep, (t) =>
      t.one(
        `insert into public.deals (org_id, title, pipeline_id, stage_id, amount) values ($1, 'Synthetic stage deal', $2, $3, 500) returning id, closed_at`,
        [w.orgA, w.pipelineA, w.stagesA["Lead in"]],
      ),
    );
    expect(deal!.closed_at).toBeNull();
    const won = await w.db.as(w.u.rep, (t) =>
      t.one(`select stage_id, closed_at from public.move_deal_stage($1, $2)`, [
        deal!.id,
        w.stagesA["Won"],
      ]),
    );
    expect(won!.closed_at).not.toBeNull();
    const acts = await w.db.as(w.u.viewer, (t) =>
      t.query(
        `select type, subject, actor_id from public.activities where deal_id = $1`,
        [deal!.id],
      ),
    );
    expect(acts).toEqual([
      {
        type: "stage_change",
        subject: "Stage: Lead in → Won",
        actor_id: w.u.rep,
      },
    ]);
    const reopened = await w.db.as(w.u.rep, (t) =>
      t.one(`select closed_at from public.move_deal_stage($1, $2)`, [
        deal!.id,
        w.stagesA["Proposal"],
      ]),
    );
    expect(reopened!.closed_at).toBeNull();
  });

  it("stages from another pipeline are rejected; viewers cannot move deals", async () => {
    const second = await w.db.as(w.u.admin, (t) =>
      t.one(
        `insert into public.pipelines (org_id, name) values ($1, 'Renewals') returning id`,
        [w.orgA],
      ),
    );
    const [stage] = await w.db.as(w.u.admin, (t) =>
      t.query(
        `insert into public.pipeline_stages (org_id, pipeline_id, name, position) values ($1, $2, 'Renewal due', 0) returning id`,
        [w.orgA, second!.id],
      ),
    );
    const deal = await w.db.as(w.u.manager, (t) =>
      t.one(
        `insert into public.deals (org_id, title, pipeline_id, stage_id) values ($1, 'Synthetic', $2, $3) returning id`,
        [w.orgA, w.pipelineA, w.stagesA["Qualified"]],
      ),
    );
    await expectPgError(
      w.db.as(w.u.manager, (t) =>
        t.query(`select public.move_deal_stage($1, $2)`, [deal!.id, stage.id]),
      ),
      "23503",
    );
    await expectPgError(
      w.db.as(w.u.viewer, (t) =>
        t.query(`select public.move_deal_stage($1, $2)`, [
          deal!.id,
          w.stagesA["Won"],
        ]),
      ),
      "P0002",
    );
  });
});

describe("lead conversion", () => {
  it("creates company, contact and deal in one transaction and marks the lead converted", async () => {
    const lead = await w.db.as(w.u.rep, (t) =>
      t.one(
        `insert into public.leads (org_id, title, contact_name, email, company_name, estimated_value) values ($1, 'Synthetic conversion', 'Sam Synthetic', 'sam@example.test', 'Convert Co', 2500) returning id`,
        [w.orgA],
      ),
    );
    const deal = await w.db.as(w.u.rep, (t) =>
      t.one(`select * from public.convert_lead($1)`, [lead!.id]),
    );
    expect(deal).toMatchObject({
      amount: "2500.00",
      stage_id: w.stagesA["Lead in"],
      owner_id: w.u.rep,
      lead_id: lead!.id,
    });
    const after = await w.db.query(
      `select status, converted_deal_id from public.leads where id = $1`,
      [lead!.id],
    );
    expect(after[0]).toEqual({
      status: "converted",
      converted_deal_id: deal!.id,
    });
    const company = await w.db.query(
      `select name from public.companies where id = $1`,
      [deal!.company_id],
    );
    expect(company[0].name).toBe("Convert Co");
    const contact = await w.db.query(
      `select first_name, email, company_id from public.contacts where id = $1`,
      [deal!.contact_id],
    );
    expect(contact[0]).toEqual({
      first_name: "Sam Synthetic",
      email: "sam@example.test",
      company_id: deal!.company_id,
    });
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(`select public.convert_lead($1)`, [lead!.id]),
      ),
      "23514",
    );
  });

  it("reuses an existing company (case-insensitive) instead of duplicating it", async () => {
    await w.db.as(w.u.rep, (t) =>
      t.query(
        `insert into public.companies (org_id, name) values ($1, 'Reuse Industries')`,
        [w.orgA],
      ),
    );
    const lead = await w.db.as(w.u.rep, (t) =>
      t.one(
        `insert into public.leads (org_id, title, company_name) values ($1, 'Synthetic reuse', 'reuse industries') returning id`,
        [w.orgA],
      ),
    );
    await w.db.as(w.u.rep, (t) =>
      t.query(`select public.convert_lead($1)`, [lead!.id]),
    );
    const n = await w.db.query(
      `select count(*)::int as n from public.companies where org_id = $1 and lower(name) = 'reuse industries'`,
      [w.orgA],
    );
    expect(n[0].n).toBe(1);
  });

  it("rolls back completely when not permitted (viewer, or another rep's lead)", async () => {
    const lead = await w.db.as(w.u.rep2, (t) =>
      t.one(
        `insert into public.leads (org_id, title, company_name) values ($1, 'Synthetic guarded', 'Guarded Co') returning id`,
        [w.orgA],
      ),
    );
    await expectPgError(
      w.db.as(w.u.viewer, (t) =>
        t.query(`select public.convert_lead($1)`, [lead!.id]),
      ),
      "P0002",
    );
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(`select public.convert_lead($1)`, [lead!.id]),
      ),
      "P0002",
    );
    expect(
      (
        await w.db.query(
          `select count(*)::int as n from public.companies where name = 'Guarded Co'`,
        )
      )[0].n,
    ).toBe(0);
  });
});

describe("activity tracking", () => {
  it("reps log activities as themselves only; forged actors are refused", async () => {
    const [lead] = await seed(
      w.db,
      `insert into public.leads (org_id, owner_id, title) values ($1, $2, 'Synthetic activity lead') returning id`,
      [w.orgA, w.u.rep],
    );
    await w.db.as(w.u.rep, (t) =>
      t.query(
        `insert into public.activities (org_id, type, subject, lead_id) values ($1, 'call', 'Intro call', $2)`,
        [w.orgA, lead.id],
      ),
    );
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(
          `insert into public.activities (org_id, type, subject, lead_id, actor_id) values ($1, 'call', 'Forged', $2, $3)`,
          [w.orgA, lead.id, w.u.manager],
        ),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as(w.u.viewer, (t) =>
        t.query(
          `insert into public.activities (org_id, type, subject, lead_id) values ($1, 'note', 'Viewer note', $2)`,
          [w.orgA, lead.id],
        ),
      ),
      "42501",
    );
  });
});

describe("reporting (exact numbers on a controlled tenant)", () => {
  let org: string;
  let st: Record<string, string>;
  const from = "2026-03-01T00:00:00Z";
  const to = "2026-04-01T00:00:00Z";
  beforeAll(async () => {
    org = await createOrg(w.db, w.u.manager, "synthetic-reporting", [
      [w.u.rep, "sales_rep"],
      [w.u.viewer, "viewer"],
    ]);
    const pipeline = await defaultPipeline(w.db, org);
    st = await stagesOf(w.db, pipeline);
    const deal = (
      title: string,
      stage: string,
      amount: number,
      owner: string,
    ) =>
      seed(
        w.db,
        `insert into public.deals (org_id, title, pipeline_id, stage_id, amount, owner_id) values ($1, $2, $3, $4, $5, $6) returning id`,
        [org, title, pipeline, st[stage], amount, owner],
      );
    await deal("Open 1", "Lead in", 1000, w.u.rep); //   weighted 100
    await deal("Open 2", "Proposal", 2000, w.u.rep); //  weighted 1000
    await deal("Open 3", "Negotiation", 4000, w.u.manager); // weighted 3000
    const [won1] = await deal("Won 1", "Won", 5000, w.u.rep);
    const [won2] = await deal("Won 2", "Won", 3000, w.u.manager);
    const [lost1] = await deal("Lost 1", "Lost", 7000, w.u.rep);
    const [oldWon] = await deal("Won before range", "Won", 9999, w.u.rep);
    await seed(
      w.db,
      `update public.deals set closed_at = '2026-03-10T00:00:00Z' where id = any($1::uuid[])`,
      [`{${won1.id},${won2.id},${lost1.id}}`],
    );
    await seed(
      w.db,
      `update public.deals set closed_at = '2026-02-01T00:00:00Z' where id = $1`,
      [oldWon.id],
    );
    await seed(
      w.db,
      `insert into public.leads (org_id, title, status, estimated_value, created_at) select $1, 'L' || i, (case when i <= 2 then 'converted' else 'new' end)::public.lead_status, 100, '2026-03-05T00:00:00Z' from generate_series(1, 5) i`,
      [org],
    );
    await seed(
      w.db,
      `insert into public.leads (org_id, title, created_at) values ($1, 'Outside range', '2026-05-01T00:00:00Z')`,
      [org],
    );
    const [lead] = await seed(
      w.db,
      `select id from public.leads where org_id = $1 limit 1`,
      [org],
    );
    await seed(
      w.db,
      `insert into public.activities (org_id, type, subject, lead_id, created_at, due_at) values
      ($1, 'call', 'c1', $2, '2026-03-02T00:00:00Z', null), ($1, 'call', 'c2', $2, '2026-03-03T00:00:00Z', null),
      ($1, 'task', 'overdue', $2, '2026-03-04T00:00:00Z', now() - interval '1 day'),
      ($1, 'task', 'future', $2, '2026-03-04T00:00:00Z', now() + interval '7 days')`,
      [org, lead.id],
    );
  });

  it("pipeline_summary: counts, totals and probability-weighted values per stage", async () => {
    const rows = await w.db.as(w.u.viewer, (t) =>
      t.query(
        `select stage_name, deal_count, total_amount, weighted_amount from public.pipeline_summary where org_id = $1 order by position`,
        [org],
      ),
    );
    expect(rows).toEqual([
      {
        stage_name: "Lead in",
        deal_count: 1,
        total_amount: "1000.00",
        weighted_amount: "100.00",
      },
      {
        stage_name: "Qualified",
        deal_count: 0,
        total_amount: "0.00",
        weighted_amount: "0.00",
      },
      {
        stage_name: "Proposal",
        deal_count: 1,
        total_amount: "2000.00",
        weighted_amount: "1000.00",
      },
      {
        stage_name: "Negotiation",
        deal_count: 1,
        total_amount: "4000.00",
        weighted_amount: "3000.00",
      },
      {
        stage_name: "Won",
        deal_count: 3,
        total_amount: "17999.00",
        weighted_amount: "17999.00",
      },
      {
        stage_name: "Lost",
        deal_count: 1,
        total_amount: "7000.00",
        weighted_amount: "0.00",
      },
    ]);
  });

  it("lead_funnel: counts and value by status", async () => {
    const rows = await w.db.as(w.u.rep, (t) =>
      t.query(
        `select status, lead_count, total_value from public.lead_funnel where org_id = $1 order by status`,
        [org],
      ),
    );
    expect(rows).toEqual([
      { status: "new", lead_count: 4, total_value: "300.00" },
      { status: "converted", lead_count: 2, total_value: "200.00" },
    ]);
  });

  it("dashboard_metrics: exact KPIs for March 2026", async () => {
    const m = (await w.db.as(w.u.viewer, (t) =>
      t.one(`select public.dashboard_metrics($1, $2, $3) as m`, [
        org,
        from,
        to,
      ]),
    ))!.m as Record<string, unknown>;
    expect(m).toMatchObject({
      open_deals: 3,
      open_pipeline_value: 7000,
      weighted_pipeline_value: 4100,
      won_deals: 2,
      won_value: 8000,
      lost_deals: 1,
      win_rate: 0.6667,
      new_leads: 5,
      converted_leads: 2,
      lead_conversion_rate: 0.4,
      activities_by_type: { call: 2, task: 2 },
      overdue_tasks: 1,
    });
    expect(
      (m.top_owners as { owner_id: string; won_value: number }[]).map((o) => [
        o.owner_id,
        o.won_value,
      ]),
    ).toEqual([
      [w.u.rep, 5000],
      [w.u.manager, 3000],
    ]);
  });

  it("rejects an inverted date range", async () => {
    await expectPgError(
      w.db.as(w.u.viewer, (t) =>
        t.query(`select public.dashboard_metrics($1, $2, $3)`, [org, to, from]),
      ),
      "22023",
    );
  });
});
