// Production CrmStore: supabase-js through PostgREST, as the signed-in user. RLS authorizes every row.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ConvertLeadInput, LeadCreate, LeadUpdate } from "./schemas";
import {
  DEAL_COLUMNS,
  LEAD_COLUMNS,
  StoreError,
  leadToRow,
  mapDeal,
  mapLead,
  searchToRpcArgs,
  type CrmStore,
  type DashboardMetrics,
  type LeadSearch,
} from "./store";

type Row = Record<string, unknown>;

// Without generated Database types supabase-js returns loose unions; the mappers validate the shape instead.
// For full typing, generate types (`supabase gen types typescript`) and use SupabaseClient<Database>.
function unwrap<T>(res: { data: unknown; error: unknown }): T | null {
  if (res.error) throw StoreError.from(res.error);
  return (res.data ?? null) as T | null;
}

export function createSupabaseStore(sb: SupabaseClient): CrmStore {
  return {
    async searchLeads(search: LeadSearch) {
      const rows = unwrap<Row[]>(
        await sb
          .rpc("search_leads", searchToRpcArgs(search))
          .select(LEAD_COLUMNS),
      );
      return (rows ?? []).map(mapLead);
    },
    async getLead(id) {
      const row = unwrap<Row>(
        await sb.from("leads").select(LEAD_COLUMNS).eq("id", id).maybeSingle(),
      );
      return row ? mapLead(row) : null;
    },
    async createLead(input: LeadCreate) {
      const row = unwrap<Row>(
        await sb
          .from("leads")
          .insert(leadToRow(input))
          .select(LEAD_COLUMNS)
          .single(),
      );
      return mapLead(row as Row);
    },
    async updateLead(id, patch: LeadUpdate) {
      const row = unwrap<Row>(
        await sb
          .from("leads")
          .update(leadToRow(patch))
          .eq("id", id)
          .select(LEAD_COLUMNS)
          .maybeSingle(),
      );
      return row ? mapLead(row) : null;
    },
    async deleteLead(id) {
      const rows = unwrap<Row[]>(
        await sb.from("leads").delete().eq("id", id).select("id"),
      );
      return (rows ?? []).length > 0;
    },
    async convertLead(id, input: ConvertLeadInput) {
      const args = {
        p_lead: id,
        p_pipeline: input.pipelineId ?? null,
        p_amount: input.amount ?? null,
      };
      const row = unwrap<Row>(
        await sb.rpc("convert_lead", args).select(DEAL_COLUMNS).single(),
      );
      return mapDeal(row as Row);
    },
    async getDeal(id) {
      const row = unwrap<Row>(
        await sb.from("deals").select(DEAL_COLUMNS).eq("id", id).maybeSingle(),
      );
      return row ? mapDeal(row) : null;
    },
    async moveDealStage(id, stageId) {
      const row = unwrap<Row>(
        await sb
          .rpc("move_deal_stage", { p_deal: id, p_stage: stageId })
          .select(DEAL_COLUMNS)
          .single(),
      );
      return mapDeal(row as Row);
    },
    async dashboard(orgId, from, to) {
      const data = unwrap<DashboardMetrics>(
        await sb.rpc("dashboard_metrics", {
          p_org: orgId,
          p_from: from,
          p_to: to,
        }),
      );
      return data as DashboardMetrics;
    },
  };
}
