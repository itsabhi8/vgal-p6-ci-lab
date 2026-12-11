// Role-based access control: every role × operation against the RLS policies, as the real API roles.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectPgError } from "./db-harness.mjs";
import { createWorld, seed, type World } from "./fixtures";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => w?.db.close());

type Table = "companies" | "contacts" | "leads" | "deals";
const TABLES: Table[] = ["companies", "contacts", "leads", "deals"];

// Minimal valid row for each table (org, owner).
function rowSql(table: Table): string {
  switch (table) {
    case "companies":
      return `insert into public.companies (org_id, owner_id, name) values ($1, $2, 'Synthetic Co') returning id`;
    case "contacts":
      return `insert into public.contacts (org_id, owner_id, first_name) values ($1, $2, 'Synthetic') returning id`;
    case "leads":
      return `insert into public.leads (org_id, owner_id, title) values ($1, $2, 'Synthetic lead') returning id`;
    // Stage ids are passed in (looked up as superuser): selecting them through RLS would silently insert 0 rows
    // for callers who cannot see the stages, and the test would prove nothing.
    case "deals":
      return `insert into public.deals (org_id, owner_id, title, pipeline_id, stage_id) values ($1, $2, 'Synthetic deal', $3, $4) returning id`;
  }
}
const params = (table: Table, org: string, owner: string) =>
  table === "deals"
    ? [org, owner, w.pipelineA, w.stagesA["Lead in"]]
    : [org, owner];
const insertAs = async (
  who: string | null,
  table: Table,
  org: string,
  owner: string,
) => {
  const row = await w.db.as(who, (t) =>
    t.one(rowSql(table), params(table, org, owner)),
  );
  if (!row) throw new Error(`insert into ${table} returned no row`);
  return row;
};
const seedRow = async (table: Table, owner: string) =>
  (await seed(w.db, rowSql(table), params(table, w.orgA, owner)))[0]
    .id as string;
const countVisible = (who: string | null, table: Table) =>
  w.db.as(who, (t) =>
    t.one(`select count(*)::int as n from public.${table} where org_id = $1`, [
      w.orgA,
    ]),
  );

describe.each(TABLES)("%s", (table) => {
  it("members of the organization read; outsiders see nothing; anon is refused", async () => {
    await seedRow(table, w.u.rep);
    for (const who of [w.u.owner, w.u.admin, w.u.manager, w.u.rep, w.u.viewer])
      expect((await countVisible(who, table))!.n).toBeGreaterThan(0);
    expect((await countVisible(w.u.outsider, table))!.n).toBe(0);
    expect((await countVisible(w.u.ownerB, table))!.n).toBe(0);
    await expectPgError(countVisible(null, table), "42501");
  });

  it("viewers and outsiders cannot create; reps create only rows they own; managers assign any member", async () => {
    await expectPgError(
      insertAs(w.u.viewer, table, w.orgA, w.u.viewer),
      "42501",
    );
    await expectPgError(
      insertAs(w.u.outsider, table, w.orgA, w.u.outsider),
      "42501",
    );
    expect(await insertAs(w.u.rep, table, w.orgA, w.u.rep)).toBeTruthy();
    await expectPgError(insertAs(w.u.rep, table, w.orgA, w.u.rep2), "42501");
    expect(await insertAs(w.u.manager, table, w.orgA, w.u.rep2)).toBeTruthy();
    expect(await insertAs(w.u.admin, table, w.orgA, w.u.admin)).toBeTruthy();
  });

  it("reps update only their own rows (and cannot give them away); managers update any", async () => {
    const own = await seedRow(table, w.u.rep);
    const other = await seedRow(table, w.u.rep2);
    const touch = (who: string, id: string, set = "updated_at = now()") =>
      w.db.as(who, (t) =>
        t.query(
          `update public.${table} set ${set} where id = $1 returning id`,
          [id],
        ),
      );
    expect(await touch(w.u.rep, own)).toHaveLength(1);
    expect(await touch(w.u.rep, other)).toHaveLength(0);
    expect(await touch(w.u.viewer, own)).toHaveLength(0);
    await expectPgError(
      touch(w.u.rep, own, `owner_id = '${w.u.rep2}'`),
      "42501",
    );
    expect(await touch(w.u.manager, other)).toHaveLength(1);
  });

  it("only managers and above delete", async () => {
    const id = await seedRow(table, w.u.rep);
    const del = (who: string) =>
      w.db.as(who, (t) =>
        t.query(`delete from public.${table} where id = $1 returning id`, [id]),
      );
    expect(await del(w.u.rep)).toHaveLength(0);
    expect(await del(w.u.viewer)).toHaveLength(0);
    expect(await del(w.u.ownerB)).toHaveLength(0);
    expect(await del(w.u.manager)).toHaveLength(1);
  });
});

describe("memberships and organizations", () => {
  it("organizations are created only through create_organization (caller becomes owner)", async () => {
    await expectPgError(
      w.db.as(w.u.outsider, (t) =>
        t.query(
          `insert into public.organizations (name, slug) values ('X', 'x-direct')`,
        ),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as(null, (t) =>
        t.query(`select public.create_organization('X', 'x-anon')`),
      ),
      "42501",
    );
    const org = await w.db.as(w.u.outsider, (t) =>
      t.one(
        `select id from public.create_organization('Synthetic Solo', 'synthetic-solo')`,
      ),
    );
    const m = await w.db.query(
      `select role from public.memberships where org_id = $1 and user_id = $2`,
      [org!.id, w.u.outsider],
    );
    expect(m[0].role).toBe("owner");
  });

  it("admins add members up to admin; only owners grant owner; reps add nobody", async () => {
    const add = (who: string, user: string, role: string) =>
      w.db.as(
        who,
        (t) =>
          t.query(
            `insert into public.memberships (org_id, user_id, role) values ($1, $2, $3)`,
            [w.orgA, user, role],
          ),
        { rollback: true },
      );
    await expectPgError(add(w.u.rep, w.u.outsider, "viewer"), "42501");
    await expectPgError(add(w.u.manager, w.u.outsider, "viewer"), "42501");
    await add(w.u.admin, w.u.outsider, "viewer");
    await add(w.u.admin, w.u.outsider, "admin");
    await expectPgError(add(w.u.admin, w.u.outsider, "owner"), "42501");
    await add(w.u.owner, w.u.outsider, "owner");
  });

  it("nobody escalates their own role; admins cannot demote owners", async () => {
    const setRole = (who: string, user: string, role: string) =>
      w.db.as(
        who,
        (t) =>
          t.query(
            `update public.memberships set role = $3 where org_id = $1 and user_id = $2 returning user_id`,
            [w.orgA, user, role],
          ),
        { rollback: true },
      );
    expect(await setRole(w.u.rep, w.u.rep, "admin")).toHaveLength(0);
    expect(await setRole(w.u.manager, w.u.manager, "owner")).toHaveLength(0);
    await expectPgError(setRole(w.u.admin, w.u.admin, "owner"), "42501");
    expect(await setRole(w.u.admin, w.u.owner, "viewer")).toHaveLength(0);
    expect(await setRole(w.u.admin, w.u.rep, "manager")).toHaveLength(1);
    await expectPgError(
      w.db.as(w.u.admin, (t) =>
        t.query(
          `update public.memberships set user_id = $2 where org_id = $1 and user_id = $3`,
          [w.orgA, w.u.outsider, w.u.rep],
        ),
      ),
      "42501",
    );
  });

  it("members may leave, but the last owner cannot", async () => {
    await expectPgError(
      w.db.as(
        w.u.owner,
        (t) =>
          t.query(
            `delete from public.memberships where org_id = $1 and user_id = $2`,
            [w.orgA, w.u.owner],
          ),
        { rollback: true },
      ),
      "23514",
    );
    const left = await w.db.as(
      w.u.rep2,
      (t) =>
        t.query(
          `delete from public.memberships where org_id = $1 and user_id = $2 returning user_id`,
          [w.orgA, w.u.rep2],
        ),
      { rollback: true },
    );
    expect(left).toHaveLength(1);
  });

  it("admins rename the organization, managers cannot; only owners delete it", async () => {
    const rename = (who: string) =>
      w.db.as(
        who,
        (t) =>
          t.query(
            `update public.organizations set name = 'Renamed' where id = $1 returning id`,
            [w.orgA],
          ),
        { rollback: true },
      );
    expect(await rename(w.u.manager)).toHaveLength(0);
    expect(await rename(w.u.admin)).toHaveLength(1);
    const drop = (who: string) =>
      w.db.as(
        who,
        (t) =>
          t.query(
            `delete from public.organizations where id = $1 returning id`,
            [w.orgA],
          ),
        { rollback: true },
      );
    expect(await drop(w.u.admin)).toHaveLength(0);
    expect(await drop(w.u.owner)).toHaveLength(1); // rolled back; cascade passes the last-owner guard
  });

  it("pipelines and stages are managed by admins only", async () => {
    const addStage = (who: string) =>
      w.db.as(
        who,
        (t) =>
          t.query(
            `insert into public.pipeline_stages (org_id, pipeline_id, name, position) values ($1, $2, 'Extra', 9)`,
            [w.orgA, w.pipelineA],
          ),
        { rollback: true },
      );
    await expectPgError(addStage(w.u.manager), "42501");
    await addStage(w.u.admin);
  });

  it("profiles: co-members are visible, outsiders are not; only your own name is editable", async () => {
    const names = (
      await w.db.as(w.u.rep, (t) => t.query(`select id from public.profiles`))
    ).map((r) => r.id);
    expect(names).toContain(w.u.manager);
    expect(names).not.toContain(w.u.ownerB);
    expect(
      await w.db.as(
        w.u.rep,
        (t) =>
          t.query(
            `update public.profiles set full_name = 'X' where id = $1 returning id`,
            [w.u.manager],
          ),
        { rollback: true },
      ),
    ).toHaveLength(0);
    expect(
      await w.db.as(
        w.u.rep,
        (t) =>
          t.query(
            `update public.profiles set full_name = 'Synthetic Rep' where id = $1 returning id`,
            [w.u.rep],
          ),
        { rollback: true },
      ),
    ).toHaveLength(1);
    await expectPgError(
      w.db.as(w.u.rep, (t) =>
        t.query(
          `update public.profiles set id = gen_random_uuid() where id = $1`,
          [w.u.rep],
        ),
      ),
      "42501",
    );
  });
});

describe("audit log", () => {
  it("records writes with the acting user; admins read it, others cannot; nobody can write or erase it", async () => {
    const lead = await w.db.as(w.u.rep, (t) =>
      t.one(
        `insert into public.leads (org_id, title) values ($1, 'Audited lead') returning id`,
        [w.orgA],
      ),
    );
    const forAdmin = await w.db.as(w.u.admin, (t) =>
      t.query(
        `select action, actor_id from public.audit_log where record_id = $1`,
        [lead!.id],
      ),
    );
    expect(forAdmin).toEqual([{ action: "insert", actor_id: w.u.rep }]);
    expect(
      await w.db.as(w.u.manager, (t) =>
        t.query(`select 1 from public.audit_log where record_id = $1`, [
          lead!.id,
        ]),
      ),
    ).toHaveLength(0);
    expect(
      await w.db.as(w.u.ownerB, (t) =>
        t.query(`select 1 from public.audit_log where record_id = $1`, [
          lead!.id,
        ]),
      ),
    ).toHaveLength(0);
    await expectPgError(
      w.db.as(w.u.admin, (t) => t.query(`delete from public.audit_log`)),
      "42501",
    );
    await expectPgError(
      w.db.as(w.u.admin, (t) =>
        t.query(`update public.audit_log set action = 'delete'`),
      ),
      "42501",
    );
    await expectPgError(
      w.db.as(w.u.admin, (t) =>
        t.query(
          `insert into public.audit_log (org_id, table_name, action) values ($1, 'x', 'insert')`,
          [w.orgA],
        ),
      ),
      "42501",
    );
  });
});
