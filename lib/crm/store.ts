// Data-access contract for the CRM API. The production implementation is supabase-store.ts (supabase-js through
// PostgREST, which applies RLS). Tests implement the same interface against real Postgres (tests/db/pg-store.ts).
// Both send the same rows to the same SQL (tables, RLS and functions), so the HTTP layer is tested against the
// real authorization rules.
import type {
  ConvertLeadInput,
  LeadCreate,
  LeadListQuery,
  LeadSource,
  LeadStatus,
  LeadUpdate,
} from "./schemas";

export type Lead = {
  id: string;
  orgId: string;
  title: string;
  contactName: string | null;
  email: string | null;
  companyName: string | null;
  source: LeadSource;
  status: LeadStatus;
  score: number;
  estimatedValue: number | null;
  ownerId: string | null;
  convertedDealId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Deal = {
  id: string;
  orgId: string;
  pipelineId: string;
  stageId: string;
  title: string;
  amount: number;
  currency: string;
  companyId: string | null;
  contactId: string | null;
  leadId: string | null;
  ownerId: string | null;
  closedAt: string | null;
  createdAt: string;
};

export type DashboardMetrics = {
  open_deals: number;
  open_pipeline_value: number;
  weighted_pipeline_value: number;
  won_deals: number;
  won_value: number;
  lost_deals: number;
  win_rate: number | null;
  new_leads: number;
  converted_leads: number;
  lead_conversion_rate: number | null;
  activities_by_type: Record<string, number>;
  overdue_tasks: number;
  top_owners: {
    owner_id: string;
    full_name: string | null;
    won_value: number;
  }[];
};

/** Search parameters as sent to public.search_leads (limit already includes the +1 look-ahead row). */
export type LeadSearch = Omit<LeadListQuery, "cursor"> & {
  after?: [string, string];
};

export interface CrmStore {
  searchLeads(search: LeadSearch): Promise<Lead[]>;
  getLead(id: string): Promise<Lead | null>;
  createLead(input: LeadCreate): Promise<Lead>;
  /** null when the row does not exist or the caller may not update it (RLS filters it out). */
  updateLead(id: string, patch: LeadUpdate): Promise<Lead | null>;
  /** false when nothing was deleted (absent or not permitted). */
  deleteLead(id: string): Promise<boolean>;
  convertLead(id: string, input: ConvertLeadInput): Promise<Deal>;
  getDeal(id: string): Promise<Deal | null>;
  moveDealStage(id: string, stageId: string): Promise<Deal>;
  dashboard(orgId: string, from: string, to: string): Promise<DashboardMetrics>;
}

export const LEAD_COLUMNS =
  "id,org_id,title,contact_name,email,company_name,source,status,score,estimated_value,owner_id,converted_deal_id,created_at,updated_at";
export const DEAL_COLUMNS =
  "id,org_id,pipeline_id,stage_id,title,amount,currency,company_id,contact_id,lead_id,owner_id,closed_at,created_at";

type Row = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function mapLead(r: Row): Lead {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    title: String(r.title),
    contactName: str(r.contact_name),
    email: str(r.email),
    companyName: str(r.company_name),
    source: r.source as LeadSource,
    status: r.status as LeadStatus,
    score: Number(r.score),
    estimatedValue: num(r.estimated_value),
    ownerId: str(r.owner_id),
    convertedDealId: str(r.converted_deal_id),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function mapDeal(r: Row): Deal {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    pipelineId: String(r.pipeline_id),
    stageId: String(r.stage_id),
    title: String(r.title),
    amount: Number(r.amount),
    currency: String(r.currency),
    companyId: str(r.company_id),
    contactId: str(r.contact_id),
    leadId: str(r.lead_id),
    ownerId: str(r.owner_id),
    closedAt: str(r.closed_at),
    createdAt: String(r.created_at),
  };
}

const LEAD_FIELD_TO_COLUMN = {
  orgId: "org_id",
  title: "title",
  contactName: "contact_name",
  email: "email",
  companyName: "company_name",
  source: "source",
  status: "status",
  score: "score",
  estimatedValue: "estimated_value",
  ownerId: "owner_id",
} as const;

/** camelCase API input → snake_case columns; only fields that are present. Allowlisted: no mass assignment. */
export function leadToRow(input: Partial<LeadCreate>): Row {
  const row: Row = {};
  for (const [field, column] of Object.entries(LEAD_FIELD_TO_COLUMN)) {
    const value = (input as Row)[field];
    if (value !== undefined) row[column] = value;
  }
  return row;
}

export function searchToRpcArgs(s: LeadSearch): Row {
  return {
    p_org: s.orgId,
    p_query: s.q ?? null,
    p_status: s.status ?? null,
    p_owner: s.owner ?? null,
    p_min_value: s.minValue ?? null,
    p_after_created: s.after?.[0] ?? null,
    p_after_id: s.after?.[1] ?? null,
    p_limit: s.limit,
  };
}

/** Normalised data-layer error carrying the Postgres SQLSTATE (PostgREST forwards it as error.code). */
export class StoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StoreError";
  }
  static from(e: unknown): StoreError {
    if (e instanceof StoreError) return e;
    const o = (e ?? {}) as { code?: unknown; message?: unknown };
    return new StoreError(
      typeof o.code === "string" ? o.code : "UNKNOWN",
      typeof o.message === "string" ? o.message : String(e),
    );
  }
}
