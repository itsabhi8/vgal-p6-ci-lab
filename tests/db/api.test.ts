// HTTP API tests: the production route handlers (lib/crm/handlers.ts) with real Request objects, backed by real
// Postgres + RLS through pg-store. Covers auth, CSRF, validation, RBAC, IDOR, pagination, errors and endpoints.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCrmHandlers } from "../../lib/crm/handlers";
import { StoreError, type CrmStore } from "../../lib/crm/store";
import { createWorld, seed, type World } from "./fixtures";
import { createPgStore } from "./pg-store";

const ORIGIN = "http://crm.test";
let w: World;
let crm: ReturnType<typeof createCrmHandlers>;
let currentUser: string | null = null;

beforeAll(async () => {
  w = await createWorld();
  crm = createCrmHandlers(async () => ({
    userId: currentUser,
    store: createPgStore(w.db, currentUser),
  }));
});
afterAll(async () => w?.db.close());

type Call = {
  user: string | null;
  path: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  id?: string;
};
// ctx is required (never): accepts both dynamic handlers (ctx required) and static ones (ctx optional).
async function call(
  handler: (req: Request, ctx: never) => Promise<Response>,
  c: Call,
) {
  currentUser = c.user;
  const method = c.method ?? "GET";
  const headers: Record<string, string> = {
    ...(method !== "GET" ? { origin: ORIGIN } : {}),
    ...c.headers,
  };
  let body: string | undefined;
  if (c.body !== undefined) {
    body = typeof c.body === "string" ? c.body : JSON.stringify(c.body);
    headers["content-type"] ??= "application/json";
  }
  const req = new Request(`${ORIGIN}${c.path}`, { method, headers, body });
  const res = await handler(
    req,
    (c.id ? { params: Promise.resolve({ id: c.id }) } : undefined) as never,
  );
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}
const newLead = async (
  owner: string,
  title = "Synthetic API lead",
  org = w.orgA,
) =>
  (
    await seed(
      w.db,
      `insert into public.leads (org_id, owner_id, title) values ($1, $2, $3) returning id`,
      [org, owner, title],
    )
  )[0].id as string;

describe("authentication and request hygiene", () => {
  it("401 without a verified user", async () => {
    expect(
      (
        await call(crm.leads.GET, {
          user: null,
          path: `/api/crm/leads?orgId=${w.orgA}`,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(crm.dashboard.GET, {
          user: null,
          path: `/api/crm/dashboard?orgId=${w.orgA}`,
        })
      ).status,
    ).toBe(401);
  });
  it("403 for cross-origin or origin-less state changes (CSRF); same-origin passes", async () => {
    const body = { orgId: w.orgA, title: "CSRF probe" };
    expect(
      (
        await call(crm.leads.POST, {
          user: w.u.rep,
          method: "POST",
          path: "/api/crm/leads",
          body,
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    const noOrigin = new Request(`${ORIGIN}/api/crm/leads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    currentUser = w.u.rep;
    expect((await crm.leads.POST(noOrigin)).status).toBe(403);
    const fetchMeta = new Request(`${ORIGIN}/api/crm/leads`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify(body),
    });
    expect((await crm.leads.POST(fetchMeta)).status).toBe(201);
  });
  it("415 for non-JSON, 413 for oversized bodies, 400 for malformed JSON", async () => {
    const base = { user: w.u.rep, method: "POST", path: "/api/crm/leads" };
    expect(
      (
        await call(crm.leads.POST, {
          ...base,
          body: "title=x",
          headers: { "content-type": "application/x-www-form-urlencoded" },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await call(crm.leads.POST, {
          ...base,
          body: { orgId: w.orgA, title: "x".repeat(40_000) },
        })
      ).status,
    ).toBe(413);
    expect(
      (await call(crm.leads.POST, { ...base, body: '{"orgId":' })).status,
    ).toBe(400);
  });
});

describe("validation (Zod) and mass assignment", () => {
  it("rejects bad query parameters", async () => {
    for (const qs of [
      "orgId=nope",
      `orgId=${w.orgA}&limit=500`,
      `orgId=${w.orgA}&status=won`,
      `orgId=${w.orgA}&cursor=garbage`,
      `orgId=${w.orgA}&unknown=1`,
    ]) {
      const r = await call(crm.leads.GET, {
        user: w.u.rep,
        path: `/api/crm/leads?${qs}`,
      });
      expect(r.status, qs).toBe(400);
      expect(r.json.error.code).toBe("VALIDATION");
    }
  });
  it("rejects bad bodies, unknown keys (no mass assignment) and creating leads as converted", async () => {
    const post = (body: unknown) =>
      call(crm.leads.POST, {
        user: w.u.rep,
        method: "POST",
        path: "/api/crm/leads",
        body,
      });
    expect((await post({ orgId: w.orgA, title: "X", score: 101 })).status).toBe(
      400,
    );
    expect(
      (await post({ orgId: w.orgA, title: "X", email: "nope" })).status,
    ).toBe(400);
    expect(
      (await post({ orgId: w.orgA, title: "X", org_id: w.orgB })).status,
    ).toBe(400);
    expect(
      (await post({ orgId: w.orgA, title: "X", id: crypto.randomUUID() }))
        .status,
    ).toBe(400);
    expect(
      (await post({ orgId: w.orgA, title: "X", status: "converted" })).status,
    ).toBe(400);
    expect((await post({ orgId: w.orgA })).status).toBe(400);
  });
  it("400 for malformed ids in the path", async () => {
    expect(
      (
        await call(crm.lead.GET, {
          user: w.u.rep,
          path: "/api/crm/leads/1",
          id: "1",
        })
      ).status,
    ).toBe(400);
  });
});

describe("leads CRUD and authorization (RLS through HTTP)", () => {
  it("201 create: the rep becomes owner; Location header points to the record", async () => {
    const r = await call(crm.leads.POST, {
      user: w.u.rep,
      method: "POST",
      path: "/api/crm/leads",
      body: {
        orgId: w.orgA,
        title: "Synthetic created",
        estimatedValue: 1200.5,
        source: "referral",
      },
    });
    expect(r.status).toBe(201);
    expect(r.json.data).toMatchObject({
      title: "Synthetic created",
      ownerId: w.u.rep,
      estimatedValue: 1200.5,
      status: "new",
    });
    expect(r.headers.get("location")).toBe(`/api/crm/leads/${r.json.data.id}`);
  });
  it("403 when RLS refuses the insert (other tenant, viewer, rep assigning another owner); no SQL in the message", async () => {
    const post = (user: string, body: unknown) =>
      call(crm.leads.POST, {
        user,
        method: "POST",
        path: "/api/crm/leads",
        body,
      });
    for (const [user, body] of [
      [w.u.rep, { orgId: w.orgB, title: "Cross-tenant" }],
      [w.u.viewer, { orgId: w.orgA, title: "Viewer" }],
      [w.u.rep, { orgId: w.orgA, title: "Give away", ownerId: w.u.rep2 }],
    ] as const) {
      const r = await post(user, body);
      expect(r.status).toBe(403);
      expect(JSON.stringify(r.json)).not.toMatch(
        /row-level|policy|relation|public\./i,
      );
    }
  });
  it("GET: 200 for members, 404 for other tenants and for missing ids (no existence leak)", async () => {
    const id = await newLead(w.u.rep);
    expect(
      (
        await call(crm.lead.GET, {
          user: w.u.viewer,
          path: `/api/crm/leads/${id}`,
          id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(crm.lead.GET, {
          user: w.u.repB,
          path: `/api/crm/leads/${id}`,
          id,
        })
      ).status,
    ).toBe(404);
    const missing = crypto.randomUUID();
    expect(
      (
        await call(crm.lead.GET, {
          user: w.u.rep,
          path: `/api/crm/leads/${missing}`,
          id: missing,
        })
      ).status,
    ).toBe(404);
  });
  it("PATCH: owner rep 200; other rep and viewer 403; other tenant 404; manager 200", async () => {
    const id = await newLead(w.u.rep);
    const patch = (user: string, body: unknown = { score: 60 }) =>
      call(crm.lead.PATCH, {
        user,
        method: "PATCH",
        path: `/api/crm/leads/${id}`,
        id,
        body,
      });
    expect((await patch(w.u.rep)).status).toBe(200);
    expect((await patch(w.u.rep2)).status).toBe(403);
    expect((await patch(w.u.viewer)).status).toBe(403);
    expect((await patch(w.u.repB)).status).toBe(404);
    const m = await patch(w.u.manager, {
      status: "qualified",
      ownerId: w.u.rep2,
    });
    expect(m.status).toBe(200);
    expect(m.json.data).toMatchObject({
      status: "qualified",
      ownerId: w.u.rep2,
    });
    expect((await patch(w.u.manager, {})).status).toBe(400);
  });
  it("DELETE: rep 403, other tenant 404, manager 204, then gone (404)", async () => {
    const id = await newLead(w.u.rep);
    const del = (user: string) =>
      call(crm.lead.DELETE, {
        user,
        method: "DELETE",
        path: `/api/crm/leads/${id}`,
        id,
      });
    expect((await del(w.u.rep)).status).toBe(403);
    expect((await del(w.u.ownerB)).status).toBe(404);
    expect((await del(w.u.manager)).status).toBe(204);
    expect(
      (
        await call(crm.lead.GET, {
          user: w.u.manager,
          path: `/api/crm/leads/${id}`,
          id,
        })
      ).status,
    ).toBe(404);
  });
});

describe("list endpoint: search, filters and cursor pagination", () => {
  it("follows nextCursor through every page without duplicates; filters apply", async () => {
    const org = (await w.db.as(w.u.rep2, (t) =>
      t.one(
        `select id from public.create_organization('Synthetic list', 'synthetic-list')`,
      ),
    ))!.id as string;
    await seed(
      w.db,
      `insert into public.leads (org_id, owner_id, title, status) select $1, $2, 'Paged ' || i, (case when i % 2 = 0 then 'qualified' else 'new' end)::public.lead_status from generate_series(1, 23) i`,
      [org, w.u.rep2],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await call(crm.leads.GET, {
        user: w.u.rep2,
        path: `/api/crm/leads?orgId=${org}&limit=10${cursor ? `&cursor=${cursor}` : ""}`,
      });
      expect(r.status).toBe(200);
      seen.push(...r.json.data.map((l: { id: string }) => l.id));
      cursor = r.json.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen.length).toBe(23);
    expect(new Set(seen).size).toBe(23);
    const q = await call(crm.leads.GET, {
      user: w.u.rep2,
      path: `/api/crm/leads?orgId=${org}&status=qualified&q=paged&limit=100`,
    });
    expect(q.json.data.length).toBe(11);
    expect(q.json.nextCursor).toBeNull();
    const other = await call(crm.leads.GET, {
      user: w.u.repB,
      path: `/api/crm/leads?orgId=${org}`,
    });
    expect(other.json.data).toEqual([]);
  });
});

describe("pipeline endpoints", () => {
  it("convert: owner rep 201; repeat 400; viewer 403; other tenant 404", async () => {
    const id = await newLead(w.u.rep, "Synthetic convert via API");
    const conv = (user: string) =>
      call(crm.convertLead.POST, {
        user,
        method: "POST",
        path: `/api/crm/leads/${id}/convert`,
        id,
        body: { amount: 900 },
      });
    expect((await conv(w.u.viewer)).status).toBe(403);
    expect((await conv(w.u.repB)).status).toBe(404);
    const ok = await conv(w.u.rep);
    expect(ok.status).toBe(201);
    expect(ok.json.data).toMatchObject({
      amount: 900,
      leadId: id,
      ownerId: w.u.rep,
    });
    expect((await conv(w.u.rep)).status).toBe(400);
  });
  it("stage move: 200 with closedAt on Won; viewer 403; other tenant 404; foreign stage 400", async () => {
    const [deal] = await seed(
      w.db,
      `insert into public.deals (org_id, owner_id, title, pipeline_id, stage_id, amount) values ($1, $2, 'Synthetic API deal', $3, $4, 100) returning id`,
      [w.orgA, w.u.rep, w.pipelineA, w.stagesA["Qualified"]],
    );
    const move = (user: string, stageId: string) =>
      call(crm.dealStage.POST, {
        user,
        method: "POST",
        path: `/api/crm/deals/${deal.id}/stage`,
        id: deal.id,
        body: { stageId },
      });
    expect((await move(w.u.viewer, w.stagesA["Won"])).status).toBe(403);
    expect((await move(w.u.repB, w.stagesA["Won"])).status).toBe(404);
    expect((await move(w.u.rep, w.stagesB["Won"])).status).toBe(400);
    const won = await move(w.u.rep, w.stagesA["Won"]);
    expect(won.status).toBe(200);
    expect(won.json.data.closedAt).not.toBeNull();
  });
});

describe("dashboard endpoint", () => {
  it("200 for members with all KPI keys; 403 for outsiders; 400 for bad ranges", async () => {
    const r = await call(crm.dashboard.GET, {
      user: w.u.viewer,
      path: `/api/crm/dashboard?orgId=${w.orgA}`,
    });
    expect(r.status).toBe(200);
    for (const k of [
      "open_deals",
      "open_pipeline_value",
      "weighted_pipeline_value",
      "won_value",
      "win_rate",
      "new_leads",
      "lead_conversion_rate",
      "activities_by_type",
      "overdue_tasks",
      "top_owners",
    ]) {
      expect(r.json.data, k).toHaveProperty(k);
    }
    expect(
      (
        await call(crm.dashboard.GET, {
          user: w.u.outsider,
          path: `/api/crm/dashboard?orgId=${w.orgA}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(crm.dashboard.GET, {
          user: w.u.viewer,
          path: `/api/crm/dashboard?orgId=${w.orgA}&from=2026-01-01T00:00:00Z&to=2025-01-01T00:00:00Z`,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(crm.dashboard.GET, {
          user: w.u.viewer,
          path: `/api/crm/dashboard?orgId=${w.orgA}&from=2024-01-01T00:00:00Z&to=2026-01-01T00:00:00Z`,
        })
      ).status,
    ).toBe(400);
  });
});

describe("error handling", () => {
  it("unexpected store failures become a generic 500 without internals", async () => {
    const broken = {
      searchLeads: async () => {
        throw new StoreError("XX000", "internal detail: secret table layout");
      },
    } as unknown as CrmStore;
    const h = createCrmHandlers(async () => ({
      userId: w.u.rep,
      store: broken,
    }));
    const original = console.error;
    console.error = () => {};
    try {
      const res = await h.leads.GET(
        new Request(`${ORIGIN}/api/crm/leads?orgId=${w.orgA}`),
      );
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toMatch(/secret|XX000/);
    } finally {
      console.error = original;
    }
  });
});
