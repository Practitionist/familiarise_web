/**
 * @vitest-environment node
 */

/** The settings form sends every field, so one old link must not refuse the whole save. */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
const tx = vi.hoisted(() => ({
  expertProfile: { update: vi.fn() },
  user: { update: vi.fn() },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  },
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { PUT } from "@/app/api/user/experts/[id]/route";

const ID = "0190a000-0000-7000-8000-000000000001";
const OLD = "https://example.com/github.com/asha";
const db = prisma.expertProfile as unknown as {
  findUnique: Mock;
  findUniqueOrThrow: Mock;
};

const save = (links: Record<string, string | null>) =>
  PUT(
    new NextRequest(`http://localhost/api/user/experts/${ID}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        domainId: "6f1d8a52-3b8e-4c34-9a55-0b6f3d1c2e10",
        subDomainIds: [],
        tagIds: [],
        headline: "Writer",
        ...links,
      }),
    }),
    { params: Promise.resolve({ id: ID }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
  db.findUnique.mockResolvedValue({ userId: "u-1" });
  db.findUniqueOrThrow.mockResolvedValue({
    twitterUrl: null,
    githubUrl: OLD,
    user: { linkedinUrl: OLD },
  });
});

it("saves the other fields and leaves an unchanged old link as it is", async () => {
  await save({
    githubUrl: OLD,
    linkedinUrl: OLD,
    twitterUrl: "http://x.com/asha",
  });

  const { data } = tx.expertProfile.update.mock.calls[0][0];
  expect(data).toMatchObject({
    headline: "Writer",
    twitterUrl: "https://x.com/asha",
  });
  expect(data.githubUrl).toBeUndefined();
  expect(tx.user.update).not.toHaveBeenCalled();
});

it("refuses a new link to another site and names the field", async () => {
  const res = await save({ githubUrl: `${OLD}/new` });

  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/^Enter a GitHub link/);
  expect(tx.expertProfile.update).not.toHaveBeenCalled();
});

it("clears a link that is sent empty", async () => {
  await save({ githubUrl: null, linkedinUrl: null });

  expect(tx.expertProfile.update.mock.calls[0][0].data.githubUrl).toBeNull();
  expect(tx.user.update).toHaveBeenCalledWith({
    where: { id: "u-1" },
    data: { linkedinUrl: null },
  });
});
