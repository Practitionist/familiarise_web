/**
 * @vitest-environment node
 */

/**
 * Back-office search boxes match an id only whole. A substring filter on an id column cannot run once
 * the column is a uuid, so a typed id matches exactly and every other term searches the text fields.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const calls: Array<{ model: string; method: string; args: unknown }> =
  vi.hoisted(() => []);

function defaultFor(method: string): unknown {
  if (method === "findMany" || method === "groupBy") return [];
  if (method === "count") return 0;
  if (method === "aggregate") return { _sum: {}, _count: {} };
  return null;
}

vi.mock("@/lib/prisma", () => {
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: unknown) => {
          calls.push({ model: name, method, args });
          return defaultFor(method);
        },
      },
    );
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "__esModule") return false;
        if (prop === "$queryRaw") return async () => [];
        if (prop === "$transaction")
          return async (arg: unknown) =>
            Array.isArray(arg)
              ? Promise.all(arg)
              : (arg as (tx: unknown) => unknown)(client);
        return model(prop);
      },
    },
  );
  return { __esModule: true, default: client };
});
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as invoicesGet } from "@/app/api/admin/invoices/route";
import { GET as creditsGet } from "@/app/api/admin/referrals/credits/route";
import { GET as waiversGet } from "@/app/api/admin/referrals/waivers/route";
import { GET as moderationGet } from "@/app/api/staff/moderation/reports/route";
import { getStaffAppointments } from "@/lib/data/staff-appointments";

const UUID = "0193a8b2-5c4e-7abc-8def-0123456789ab";
const ID_SUBSTRING =
  /"(id|userId|paymentId|expertProfileId|referralId)":\{"(contains|startsWith|endsWith)"/;

type Surface = {
  label: string;
  model: string;
  /** The read that carries the search filter; `findMany` unless the list pages another way. */
  method?: string;
  run: (q: string) => Promise<unknown>;
  idFields: string[];
};

const get = (handler: (req: NextRequest) => Promise<Response>, path: string) =>
  handler(new NextRequest(`http://localhost${path}`));

const surfaces: Surface[] = [
  {
    label: "learner invoices",
    model: "consumerInvoice",
    run: (q) => get(invoicesGet, `/api/admin/invoices?scope=b2c&q=${q}`),
    idFields: ["paymentId", "userId"],
  },
  {
    label: "organisation invoices",
    model: "organizationInvoice",
    run: (q) => get(invoicesGet, `/api/admin/invoices?scope=b2b&q=${q}`),
    idFields: ["id"],
  },
  {
    label: "referral credits",
    model: "referralCredit",
    run: (q) => get(creditsGet, `/api/admin/referrals/credits?q=${q}`),
    idFields: ["id", "userId"],
  },
  {
    label: "fee waivers",
    model: "expertFeeWaiver",
    run: (q) => get(waiversGet, `/api/admin/referrals/waivers?q=${q}`),
    idFields: ["id", "expertProfileId", "referralId"],
  },
  {
    label: "moderation reports",
    model: "moderationReport",
    run: (q) => get(moderationGet, `/api/staff/moderation/reports?search=${q}`),
    idFields: ["id"],
  },
  {
    label: "staff appointments",
    model: "appointment",
    // The list pages by session time, so its filter rides the tab counts.
    method: "count",
    run: (q) => getStaffAppointments({ search: q, scope: { kind: "all" } }),
    idFields: ["id"],
  },
];

function wheresOf(model: string, method = "findMany"): string {
  return JSON.stringify(
    calls
      .filter((c) => c.model === model && c.method === method)
      .map((c) => (c.args as { where?: unknown }).where),
  );
}

beforeEach(() => {
  calls.length = 0;
});

describe.each(surfaces)("$label search", ({ model, method, run, idFields }) => {
  it("matches a typed id exactly on each id field", async () => {
    await run(UUID);
    const where = wheresOf(model, method);
    expect(where).not.toMatch(ID_SUBSTRING);
    for (const field of idFields) {
      expect(where).toContain(`{"${field}":"${UUID}"}`);
    }
  });

  it("keeps any other term off the id fields", async () => {
    await run("acme");
    const where = wheresOf(model, method);
    expect(where).toContain("acme");
    expect(where).not.toMatch(ID_SUBSTRING);
    for (const field of idFields) {
      expect(where).not.toContain(`{"${field}":"acme"}`);
    }
  });
});

describe.each(surfaces)(
  "$label search, uuid in capitals",
  ({ model, method, run, idFields }) => {
    it("matches the stored lowercase form", async () => {
      await run(UUID.toUpperCase());
      const where = wheresOf(model, method);
      for (const field of idFields) {
        expect(where).toContain(`{"${field}":"${UUID}"}`);
      }
    });
  },
);

describe("a term in the old Better Auth id shape", () => {
  // Every user id is a uuid, so a 32-character base62 term names no id column.
  const TERM = "Xk9aQ2mPz7LrT4bN8vWc3HdY6sFj1GeU";
  it.each(surfaces.filter((s) => s.idFields.includes("userId")))(
    "matches no id field on $label",
    async ({ model, method, run, idFields }) => {
      await run(TERM);
      const where = wheresOf(model, method);
      for (const field of idFields) {
        expect(where).not.toContain(`{"${field}":"${TERM}"}`);
      }
    },
  );
});
