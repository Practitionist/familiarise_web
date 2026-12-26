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
vi.mock("@/components/collaborators/InvitationsPanel", () => ({
  InvitationsPanel: () => null,
}));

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
