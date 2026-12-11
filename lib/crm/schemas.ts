// Trust-boundary validation for the CRM API (Zod 4). These mirror the database CHECK constraints, so bad input
// fails fast with a 400. The database stays the final authority.
import { z } from "zod";

export const LEAD_STATUSES = [
  "new",
  "contacted",
  "qualified",
  "unqualified",
  "converted",
] as const;
export const LEAD_SOURCES = [
  "website",
  "referral",
  "event",
  "outbound",
  "partner",
  "other",
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export type LeadSource = (typeof LEAD_SOURCES)[number];

const text = (max: number) => z.string().trim().min(1).max(max);
const money = z.number().nonnegative().max(999_999_999_999.99);

const leadFields = {
  title: text(200),
  contactName: text(200).nullable(),
  email: z.email().max(254).nullable(),
  companyName: text(200).nullable(),
  source: z.enum(LEAD_SOURCES),
  status: z.enum(LEAD_STATUSES).exclude(["converted"]),
  score: z.int().min(0).max(100),
  estimatedValue: money.nullable(),
  ownerId: z.uuid(),
};

export const leadCreateSchema = z.strictObject({
  orgId: z.uuid(),
  title: leadFields.title,
  contactName: leadFields.contactName.optional(),
  email: leadFields.email.optional(),
  companyName: leadFields.companyName.optional(),
  source: leadFields.source.optional(),
  status: leadFields.status.optional(),
  score: leadFields.score.optional(),
  estimatedValue: leadFields.estimatedValue.optional(),
  ownerId: leadFields.ownerId.optional(),
});
export type LeadCreate = z.infer<typeof leadCreateSchema>;

export const leadUpdateSchema = z
  .strictObject({
    title: leadFields.title.optional(),
    contactName: leadFields.contactName.optional(),
    email: leadFields.email.optional(),
    companyName: leadFields.companyName.optional(),
    source: leadFields.source.optional(),
    status: leadFields.status.optional(),
    score: leadFields.score.optional(),
    estimatedValue: leadFields.estimatedValue.optional(),
    ownerId: leadFields.ownerId.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    error: "at least one field is required",
  });
export type LeadUpdate = z.infer<typeof leadUpdateSchema>;

// Keyset cursor: base64url JSON of [created_at, id], taken from the last row of the previous page.
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");
}
const cursorTuple = z.tuple([z.iso.datetime({ offset: true }), z.uuid()]);
const cursorSchema = z
  .string()
  .max(200)
  .transform((value, ctx) => {
    try {
      return cursorTuple.parse(
        JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
      );
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid cursor" });
      return z.NEVER;
    }
  });

const csv = <T extends z.ZodType>(item: T, max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.split(",").filter(Boolean) : v),
    z.array(item).min(1).max(max),
  );

export const leadListQuerySchema = z.strictObject({
  orgId: z.uuid(),
  q: z.string().trim().max(200).optional(),
  status: csv(z.enum(LEAD_STATUSES), LEAD_STATUSES.length).optional(),
  owner: z.uuid().optional(),
  minValue: z.coerce.number().nonnegative().optional(),
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type LeadListQuery = z.infer<typeof leadListQuerySchema>;

export const convertLeadSchema = z.strictObject({
  pipelineId: z.uuid().optional(),
  amount: money.optional(),
});
export type ConvertLeadInput = z.infer<typeof convertLeadSchema>;

export const moveStageSchema = z.strictObject({ stageId: z.uuid() });

const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
export const dashboardQuerySchema = z
  .strictObject({
    orgId: z.uuid(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .transform((v) => {
    const to = v.to ?? new Date().toISOString();
    const from =
      v.from ??
      new Date(Date.parse(to) - 30 * 24 * 60 * 60 * 1000).toISOString();
    return { orgId: v.orgId, from, to };
  })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), {
    error: '"to" must be after "from"',
  })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= MAX_RANGE_MS, {
    error: "range is limited to 366 days",
  });

export const idSchema = z.uuid();

export const brokenOnPurpose: number = "not a number";
