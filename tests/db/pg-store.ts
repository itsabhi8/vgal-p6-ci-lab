// CrmStore over real Postgres (PGlite), executing as the given user exactly as PostgREST would: SET LOCAL ROLE
// plus JWT claims, with rows returned as JSON (to_jsonb keeps full timestamp precision, as PostgREST does).
import type { TestDb } from "./db-harness.mjs";
import {
  StoreError,
  leadToRow,
  mapDeal,
  mapLead,
  searchToRpcArgs,
  type CrmStore,
  type DashboardMetrics,
} from "../../lib/crm/store";

type Tx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
  one: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown> | null>;
};
type Row = Record<string, unknown>;

const pgArray = (v: unknown) =>
  Array.isArray(v)
    ? `{${v.map((x) => `"${String(x).replace(/["\\]/g, "\\$&")}"`).join(",")}}`
    : v;

export function createPgStore(db: TestDb, userId: string | null): CrmStore {
  const run = async <T>(fn: (t: Tx) => Promise<T>): Promise<T> => {
    try {
      return await db.as(userId, fn);
    } catch (e) {
      throw StoreError.from(e);
    }
  };
  const one = (t: Tx, sql: string, params: unknown[]) =>
    t.one(sql, params).then((r) => (r ? (r.r as Row) : null));

  return {
    searchLeads: (s) =>
      run(async (t) => {
        const a = searchToRpcArgs(s);
        const rows = await t.query(
          `select to_jsonb(l) as r from public.search_leads($1, $2, $3::public.lead_status[], $4, $5, $6::timestamptz, $7, $8) l`,
          [
            a.p_org,
            a.p_query,
            pgArray(a.p_status),
            a.p_owner,
            a.p_min_value,
            a.p_after_created,
            a.p_after_id,
            a.p_limit,
          ],
        );
        return rows.map((x) => mapLead(x.r as Row));
      }),
    getLead: (id) =>
      run(async (t) => {
        const r = await one(
          t,
          `select to_jsonb(l) as r from public.leads l where l.id = $1`,
          [id],
        );
        return r ? mapLead(r) : null;
      }),
    createLead: (input) =>
      run(async (t) => {
        const row = leadToRow(input);
        const cols = Object.keys(row);
        const sql = `insert into public.leads as l (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning to_jsonb(l) as r`;
        return mapLead((await one(t, sql, Object.values(row))) as Row);
      }),
    updateLead: (id, patch) =>
      run(async (t) => {
        const row = leadToRow(patch);
        const cols = Object.keys(row);
        const sql = `update public.leads as l set ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} where l.id = $1 returning to_jsonb(l) as r`;
        const r = await one(t, sql, [id, ...Object.values(row)]);
        return r ? mapLead(r) : null;
      }),
    deleteLead: (id) =>
      run(
        async (t) =>
          (
            await t.query(
              `delete from public.leads where id = $1 returning id`,
              [id],
            )
          ).length > 0,
      ),
    convertLead: (id, input) =>
      run(async (t) =>
        mapDeal(
          (await one(
            t,
            `select to_jsonb(d) as r from public.convert_lead($1, $2, $3) d`,
            [id, input.pipelineId ?? null, input.amount ?? null],
          )) as Row,
        ),
      ),
    getDeal: (id) =>
      run(async (t) => {
        const r = await one(
          t,
          `select to_jsonb(d) as r from public.deals d where d.id = $1`,
          [id],
        );
        return r ? mapDeal(r) : null;
      }),
    moveDealStage: (id, stageId) =>
      run(async (t) =>
        mapDeal(
          (await one(
            t,
            `select to_jsonb(d) as r from public.move_deal_stage($1, $2) d`,
            [id, stageId],
          )) as Row,
        ),
      ),
    dashboard: (orgId, from, to) =>
      run(
        async (t) =>
          (
            await t.one(
              `select public.dashboard_metrics($1, $2::timestamptz, $3::timestamptz) as m`,
              [orgId, from, to],
            )
          )?.m as DashboardMetrics,
      ),
  };
}
