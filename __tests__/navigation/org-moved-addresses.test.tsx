/**
 * A page that moved forwards its old address, keeping the query string: by
 * `next.config.mjs` where the address is enough, by the page where the answer
 * depends on the viewer's role.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { access, redirect, notFound } = vi.hoisted(() => ({
  access: { current: {} as Record<string, unknown> },
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
}));
vi.mock("next/navigation", () => ({ redirect, notFound }));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: async () => access.current,
}));
vi.mock(
  "@/app/dashboard/organization/[orgId]/collaborations/CoHosting",
  () => ({ CoHosting: () => null }),
);
vi.mock("@/app/dashboard/organization/[orgId]/catalog/OfferingsList", () => ({
  OfferingsList: () => null,
}));

import CatalogPage from "@/app/dashboard/organization/[orgId]/catalog/page";
import { payoutsTab } from "@/app/dashboard/organization/[orgId]/payouts/PayoutsPageClient";
import CollaborationsPage from "@/app/dashboard/organization/[orgId]/collaborations/page";

const open = (query: Record<string, string | string[]> = {}) =>
  CollaborationsPage({
    params: Promise.resolve({ orgId: "org_1" }),
    searchParams: Promise.resolve(query),
  });

const as = (role: string, persona: string | null = null) => {
  access.current = {
    member: {
      role,
      persona,
      expertProfileId: persona === "EXPERT" ? "cp-1" : null,
    },
    org: { name: "Academy" },
  };
};

beforeEach(() => vi.clearAllMocks());

describe("/consent", () => {
  it("is forwarded to Activity log › Data permissions", () => {
    // Read as source: importing next.config.mjs loads the Sentry plugin.
    const config = readFileSync(
      path.join(process.cwd(), "next.config.mjs"),
      "utf8",
    );
    // Next appends the request's query string to a redirect's destination.
    expect(config).toMatch(
      /source: "\/dashboard\/organization\/:orgId\/consent",\s+destination: "\/dashboard\/organization\/:orgId\/audit\/consent",\s+permanent: true,/,
    );
  });
});

describe("/collaborations", () => {
  it.each(["OWNER", "MAINTAINER", "MANAGER"])(
    "sends %s to Offerings › Co-hosts with the query",
    async (role) => {
      as(role);
      await expect(
        open({ invite: "inv 1", type: ["webinar", "class"] }),
      ).rejects.toThrow(
        "redirect:/dashboard/organization/org_1/catalog/cohosts?invite=inv+1&type=webinar&type=class",
      );
    },
  );

  it("sends a manager without a query to the bare address", async () => {
    as("OWNER", "EXPERT");
    await expect(open()).rejects.toThrow(
      /redirect:\/dashboard\/organization\/org_1\/catalog\/cohosts$/,
    );
  });

  it("stays for an expert member", async () => {
    as("MEMBER", "EXPERT");
    await expect(open({ invite: "inv_1" })).resolves.toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("is not found for a member who neither manages nor delivers", async () => {
    as("MEMBER", "LEARNER");
    await expect(open()).rejects.toThrow("notFound");
  });
});

describe("/catalog", () => {
  const catalog = (query: Record<string, string>) =>
    CatalogPage({
      params: Promise.resolve({ orgId: "org_1" }),
      searchParams: Promise.resolve(query),
    });

  it.each([
    [{ tab: "webinars" }, "/catalog?type=webinar"],
    [{ tab: "products" }, "/catalog?type=product"],
    [
      { tab: "classes", status: "archived" },
      "/catalog?type=class&status=archived",
    ],
    [{ tab: "materials" }, "/catalog/files"],
    [{ tab: "materials", planId: "p1" }, "/catalog/files?planId=p1"],
  ])("%o opens %s", async (query, to) => {
    as("OWNER");
    await expect(catalog(query)).rejects.toThrow(
      `redirect:/dashboard/organization/org_1${to}`,
    );
  });
});

describe("/payouts?tab=", () => {
  it.each([
    [null, "payouts"],
    ["runs", "payouts"],
    ["payout-account", "account"],
    ["rate-cards", "shares"],
    ["earnings", "earnings"],
    ["nonsense", "payouts"],
    ["constructor", "payouts"],
    ["__proto__", "payouts"],
  ])("%s opens %s", (asked, tab) => {
    expect(payoutsTab(asked)).toBe(tab);
  });
});
