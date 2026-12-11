// Synthetic test world: two tenants and users in every role. No real people or data.
import { createTestDb, type TestDb } from "./db-harness.mjs";

export const USER_KEYS = [
  "owner",
  "admin",
  "manager",
  "rep",
  "rep2",
  "viewer",
  "outsider",
  "ownerB",
  "repB",
] as const;
export type UserKey = (typeof USER_KEYS)[number];
export type Users = Record<UserKey, string>;

export type World = {
  db: TestDb;
  u: Users;
  orgA: string;
  orgB: string;
  pipelineA: string;
  pipelineB: string;
  stagesA: Record<string, string>;
  stagesB: Record<string, string>;
};

export async function stagesOf(
  db: TestDb,
  pipelineId: string,
): Promise<Record<string, string>> {
  const rows = await db.query(
    `select name, id from public.pipeline_stages where pipeline_id = $1`,
    [pipelineId],
  );
  return Object.fromEntries(
    rows.map((r: { name: string; id: string }) => [r.name, r.id]),
  );
}

export async function defaultPipeline(
  db: TestDb,
  orgId: string,
): Promise<string> {
  return (
    await db.query(
      `select id from public.pipelines where org_id = $1 and is_default`,
      [orgId],
    )
  )[0].id;
}

/** Create an organization as `ownerId` (through the public RPC, like the app does) and add members. */
export async function createOrg(
  db: TestDb,
  ownerId: string,
  slug: string,
  members: [string, string][] = [],
): Promise<string> {
  const org = await db.as(ownerId, (t) =>
    t.one<{ id: string }>(`select id from public.create_organization($1, $2)`, [
      `Synthetic ${slug}`,
      slug,
    ]),
  );
  if (!org) throw new Error(`create_organization returned no row for ${slug}`);
  for (const [userId, role] of members) {
    await db.as(ownerId, (t) =>
      t.query(
        `insert into public.memberships (org_id, user_id, role) values ($1, $2, $3)`,
        [org.id, userId, role],
      ),
    );
  }
  return org.id;
}

export async function createWorld(): Promise<World> {
  const db = await createTestDb();
  const u = {} as Users;
  for (const key of USER_KEYS)
    u[key] = await db.createUser(
      `${key.toLowerCase()}@example.test`,
      `Synthetic ${key}`,
    );
  const orgA = await createOrg(db, u.owner, "synthetic-org-a", [
    [u.admin, "admin"],
    [u.manager, "manager"],
    [u.rep, "sales_rep"],
    [u.rep2, "sales_rep"],
    [u.viewer, "viewer"],
  ]);
  const orgB = await createOrg(db, u.ownerB, "synthetic-org-b", [
    [u.repB, "sales_rep"],
  ]);
  const pipelineA = await defaultPipeline(db, orgA);
  const pipelineB = await defaultPipeline(db, orgB);
  return {
    db,
    u,
    orgA,
    orgB,
    pipelineA,
    pipelineB,
    stagesA: await stagesOf(db, pipelineA),
    stagesB: await stagesOf(db, pipelineB),
  };
}

/** Insert rows with the service role (bypasses RLS): for arranging test data, never for assertions. */
export async function seed(db: TestDb, sql: string, params: unknown[] = []) {
  return db.as("service", (t) => t.query(sql, params));
}
