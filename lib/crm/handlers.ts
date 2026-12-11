// CRM route handlers as a factory: production wires Supabase (server.ts); tests wire a real-Postgres store.
// Security layers, in order:
//   1. Same-origin check on state-changing requests (CSRF defence for cookie sessions).
//   2. JSON-only bodies with a size limit (415 / 413).
//   3. Authentication: no verified user → 401.
//   4. Zod validation of params, query and body: unknown keys rejected (no mass assignment) → 400.
//   5. Authorization by Postgres RLS. Rows the caller cannot see are 404 (existence is not leaked);
//      visible rows the caller cannot change are 403.
import { toHttpError } from "./errors";
import {
  convertLeadSchema,
  dashboardQuerySchema,
  encodeCursor,
  idSchema,
  leadCreateSchema,
  leadListQuerySchema,
  leadUpdateSchema,
  moveStageSchema,
} from "./schemas";
import { StoreError, type CrmStore } from "./store";
import type { z } from "zod";

export type CrmContext = { userId: string | null; store: CrmStore };
export type ResolveContext = (req: Request) => Promise<CrmContext>;
export type IdRouteContext = { params: Promise<{ id: string }> };
export type HandlerOptions = {
  allowedOrigins?: string[];
  maxBodyBytes?: number;
};

class HttpFailure extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    const details = r.error.issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    }));
    throw new HttpFailure(
      400,
      "VALIDATION",
      "The request is invalid.",
      details,
    );
  }
  return r.data;
}

export function createCrmHandlers(
  resolve: ResolveContext,
  opts: HandlerOptions = {},
) {
  const maxBody = opts.maxBodyBytes ?? 32 * 1024;

  function checkOrigin(req: Request) {
    const origin = req.headers.get("origin");
    const self = new URL(req.url).origin;
    if (
      origin === self ||
      (origin !== null && opts.allowedOrigins?.includes(origin))
    )
      return;
    if (origin === null && req.headers.get("sec-fetch-site") === "same-origin")
      return;
    throw new HttpFailure(403, "ORIGIN", "Cross-origin request rejected.");
  }

  async function readJson(req: Request): Promise<unknown> {
    if (
      !(req.headers.get("content-type") ?? "")
        .toLowerCase()
        .startsWith("application/json")
    ) {
      throw new HttpFailure(
        415,
        "CONTENT_TYPE",
        "Send JSON (Content-Type: application/json).",
      );
    }
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > maxBody)
      throw new HttpFailure(413, "TOO_LARGE", "The request body is too large.");
    const text = await req.text();
    if (Buffer.byteLength(text) > maxBody)
      throw new HttpFailure(413, "TOO_LARGE", "The request body is too large.");
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpFailure(
        400,
        "BAD_JSON",
        "The request body is not valid JSON.",
      );
    }
  }

  type Handler<C> = (
    req: Request,
    ctx: CrmContext,
    route: C,
  ) => Promise<Response>;
  // C is the route context Next.js passes as the 2nd argument ({ params }); unknown for routes without params.
  // Required for dynamic routes (Next's route-type check rejects `IdRouteContext | undefined`), optional otherwise.
  type RouteArgs<C> = unknown extends C ? [routeCtx?: C] : [routeCtx: C];
  function route<C = unknown>(fn: Handler<C>, { mutating = false } = {}) {
    return async (
      req: Request,
      ...[routeCtx]: RouteArgs<C>
    ): Promise<Response> => {
      try {
        if (mutating) checkOrigin(req);
        const ctx = await resolve(req);
        if (!ctx.userId)
          throw new HttpFailure(401, "UNAUTHENTICATED", "Sign in to continue.");
        return await fn(req, ctx, routeCtx as C);
      } catch (e) {
        if (e instanceof HttpFailure)
          return json(
            { error: { code: e.code, message: e.message, details: e.details } },
            e.status,
          );
        const h = toHttpError(e);
        if (h.status >= 500)
          console.error(
            "[crm] unexpected error",
            e instanceof StoreError ? e.code : e,
          );
        return json({ error: { code: h.code, message: h.message } }, h.status);
      }
    };
  }

  const idFrom = async (r: IdRouteContext) =>
    parse(idSchema, (await r.params).id);
  // A write that touched no row: 403 if the caller can see the row, else 404 (do not leak existence).
  const deniedOrMissing = async (visible: Promise<unknown>) => {
    if (await visible)
      throw new HttpFailure(
        403,
        "42501",
        "You do not have permission to perform this action.",
      );
    throw new HttpFailure(404, "P0002", "Not found.");
  };
  const query = (req: Request) =>
    Object.fromEntries(new URL(req.url).searchParams);

  return {
    leads: {
      GET: route(async (req, { store }) => {
        const q = parse(leadListQuerySchema, query(req));
        const rows = await store.searchLeads({
          ...q,
          limit: q.limit + 1,
          after: q.cursor,
        });
        const items = rows.slice(0, q.limit);
        const last = items[items.length - 1];
        const nextCursor =
          rows.length > q.limit && last
            ? encodeCursor(last.createdAt, last.id)
            : null;
        return json({ data: items, nextCursor });
      }),
      POST: route(
        async (req, { store }) => {
          const input = parse(leadCreateSchema, await readJson(req));
          const lead = await store.createLead(input);
          return json({ data: lead }, 201, {
            location: `/api/crm/leads/${lead.id}`,
          });
        },
        { mutating: true },
      ),
    },
    lead: {
      GET: route<IdRouteContext>(async (_req, { store }, r) => {
        const lead = await store.getLead(await idFrom(r));
        if (!lead) throw new HttpFailure(404, "P0002", "Not found.");
        return json({ data: lead });
      }),
      PATCH: route<IdRouteContext>(
        async (req, { store }, r) => {
          const id = await idFrom(r);
          const patch = parse(leadUpdateSchema, await readJson(req));
          const lead = await store.updateLead(id, patch);
          if (!lead) return deniedOrMissing(store.getLead(id));
          return json({ data: lead });
        },
        { mutating: true },
      ),
      DELETE: route<IdRouteContext>(
        async (_req, { store }, r) => {
          const id = await idFrom(r);
          if (!(await store.deleteLead(id)))
            return deniedOrMissing(store.getLead(id));
          return json(null, 204);
        },
        { mutating: true },
      ),
    },
    convertLead: {
      POST: route<IdRouteContext>(
        async (req, { store }, r) => {
          const id = await idFrom(r);
          const input = parse(convertLeadSchema, await readJson(req));
          try {
            return json({ data: await store.convertLead(id, input) }, 201);
          } catch (e) {
            if (StoreError.from(e).code === "P0002")
              return deniedOrMissing(store.getLead(id));
            throw e;
          }
        },
        { mutating: true },
      ),
    },
    dealStage: {
      POST: route<IdRouteContext>(
        async (req, { store }, r) => {
          const id = await idFrom(r);
          const { stageId } = parse(moveStageSchema, await readJson(req));
          try {
            return json({ data: await store.moveDealStage(id, stageId) });
          } catch (e) {
            if (StoreError.from(e).code === "P0002")
              return deniedOrMissing(store.getDeal(id));
            throw e;
          }
        },
        { mutating: true },
      ),
    },
    dashboard: {
      GET: route(async (req, { store }) => {
        const q = parse(dashboardQuerySchema, query(req));
        return json({
          data: await store.dashboard(q.orgId, q.from, q.to),
          range: { from: q.from, to: q.to },
        });
      }),
    },
  };
}

export type CrmHandlers = ReturnType<typeof createCrmHandlers>;
