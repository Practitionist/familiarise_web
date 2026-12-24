/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import type { PlatformRole } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import { ensureConsulteeProfile } from "@/lib/profiles/ensure-consultee-profile";
import { applyMembershipPersonaEffects } from "@/lib/api/organizations/membership-transitions";
import { isRefusal } from "@/lib/errors/refusal";

function fakeDb(opts: {
  learner?: { id: string } | null;
  expert?: { id: string } | null;
  role?: PlatformRole;
}) {
  const db = {
    learnerProfile: {
      findUnique: vi.fn(async () => opts.learner ?? null),
      upsert: vi.fn(async function () {
        return { id: "lp_new" };
      }),
    },
    expertProfile: {
      findUnique: vi.fn(async () => opts.expert ?? null),
      create: vi.fn(async function () {
        return { id: "ep_new" };
      }),
    },
    expertiseDomain: {
      upsert: vi.fn(async function () {
        return { id: "dom_general" };
      }),
    },
    user: {
      findUnique: vi.fn(async function () {
        return { role: opts.role ?? "USER" };
      }),
    },
  };
  return { db, client: db as unknown as PrismaLike };
}

describe("ensureConsulteeProfile", () => {
  it("returns an existing profile from one read and writes nothing", async () => {
    const { db, client } = fakeDb({ learner: { id: "lp_1" } });
    await expect(ensureConsulteeProfile(client, "u_1")).resolves.toBe("lp_1");
    expect(db.learnerProfile.findUnique).toHaveBeenCalledWith({
      where: { userId: "u_1" },
      select: { id: true },
    });
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.learnerProfile.upsert).not.toHaveBeenCalled();
  });

  it("creates the profile for a USER, with no mirror pointer to write", async () => {
    const { db, client } = fakeDb({ role: "USER" });
    await expect(ensureConsulteeProfile(client, "u_1")).resolves.toBe("lp_new");
    expect(db.learnerProfile.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("back-office accounts hold no persona", () => {
  it.each(["STAFF", "ADMIN"] as const)(
    "ensureConsulteeProfile refuses a %s account before the write",
    async (role) => {
      const { db, client } = fakeDb({ role });
      const error = await ensureConsulteeProfile(client, "u_1").catch(
        (e: unknown) => e,
      );
      expect(isRefusal(error) && error.code).toBe(
        "BACKOFFICE_HOLDS_NO_PERSONA",
      );
      expect(db.learnerProfile.upsert).not.toHaveBeenCalled();
    },
  );

  it.each(["STAFF", "ADMIN"] as const)(
    "the membership persona effects refuse an EXPERT seat for a %s account",
    async (role) => {
      const { db, client } = fakeDb({ role });
      const error = await applyMembershipPersonaEffects(client, {
        userId: "u_1",
        persona: "EXPERT",
      }).catch((e: unknown) => e);
      expect(isRefusal(error) && error.code).toBe(
        "BACKOFFICE_HOLDS_NO_PERSONA",
      );
      expect(db.expertProfile.create).not.toHaveBeenCalled();
    },
  );

  it("the membership persona effects create the expert profile for a USER", async () => {
    const { db, client } = fakeDb({ role: "USER" });
    await expect(
      applyMembershipPersonaEffects(client, {
        userId: "u_1",
        persona: "EXPERT",
      }),
    ).resolves.toEqual({
      persona: "EXPERT",
      learnerProfileId: null,
      expertProfileId: "ep_new",
      payoutRecipient: "SELF",
    });
    expect(db.expertProfile.create).toHaveBeenCalledTimes(1);
  });

  it("a member with no persona gets neither link and no profile", async () => {
    const { db, client } = fakeDb({ role: "STAFF" });
    await expect(
      applyMembershipPersonaEffects(client, { userId: "u_1", persona: null }),
    ).resolves.toEqual({
      persona: null,
      learnerProfileId: null,
      expertProfileId: null,
      payoutRecipient: "SELF",
    });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
