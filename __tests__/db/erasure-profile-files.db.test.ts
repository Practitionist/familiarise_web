/**
 * Erasure of profile files on real Postgres: which plans' materials leave with
 * the erased expert (personal, no co-host, no learner entitled) and which stay,
 * the columns and rows the scrub step clears, and the verification-document
 * retention filter's decision clock.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { adminStorage, removeObjects } from "../../lib/supabase-storage-core";
import {
  purgeProfileFiles,
  scrubProfileFilesTx,
} from "../../lib/compliance/erasure/profile-files";
import { publicObjectUrl } from "../../lib/storage/public-object-url";
import { decidedDocumentWhere } from "../../scripts/cleanup/sweep-verification";
import { seedHost } from "./booking/harness";
import { seedHeldSeat, seedWebinar } from "./booking/harness-seats";

const SUPABASE_URL = "https://db-tier.supabase.test";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;

const DAY_MS = 24 * 60 * 60 * 1000;

async function material(
  plan: Partial<
    Record<
      | "consultationPlanId"
      | "webinarPlanId"
      | "classPlanId"
      | "subscriptionPlanId"
      | "organizationId",
      string
    >
  >,
) {
  const storagePath = `plans/test/${randomUUID()}.pdf`;
  return prisma.planMaterial.create({
    data: {
      fileName: "handout.pdf",
      originalName: "Handout.pdf",
      fileSize: 1024,
      mimeType: "application/pdf",
      fileUrl: "",
      storagePath,
      ...plan,
    },
  });
}

async function verificationDocument(data: {
  uploadedByUserId: string;
  verificationId?: string;
}) {
  return prisma.profileVerificationDocument.create({
    data: {
      fileName: "id.pdf",
      originalName: "Identity.pdf",
      fileSize: 2048,
      mimeType: "application/pdf",
      fileUrl: "",
      storagePath: `verification/${data.uploadedByUserId}/${randomUUID()}.pdf`,
      ...data,
    },
  });
}

describe("scrubProfileFilesTx", () => {
  it("deletes a departing plan's materials and keeps an organisation's, a co-hosted and a kept-alive plan's", async () => {
    // The webinar has a learner with a confirmed seat: its plan stays alive for them.
    const webinar = await seedWebinar({ capacity: 10 });
    await seedHeldSeat(webinar, { status: "SUCCEEDED", expiresAt: null });
    const host = webinar.host;
    const owner = { consultantProfileId: host.consultantProfileId };
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const [personal, orgPlan, coHosted] = await Promise.all([
      prisma.consultationPlan.create({
        data: { title: "1:1", pricePaise: BigInt(100_000), ...owner },
      }),
      prisma.consultationPlan.create({
        data: {
          title: "Org 1:1",
          pricePaise: BigInt(100_000),
          organizationId: org.id,
          ...owner,
        },
      }),
      prisma.webinarPlan.create({
        data: {
          title: `Co-hosted ${randomUUID().slice(0, 8)}`,
          pricePaise: BigInt(50_000),
          maxParticipants: 20,
          ...owner,
        },
      }),
    ]);
    const coHost = await seedHost();
    await prisma.collaborator.create({
      data: {
        consultantProfileId: coHost.consultantProfileId,
        collaboratorType: "WEBINAR",
        webinarPlanId: coHosted.id,
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1000,
      },
    });
    const departing = await material({ consultationPlanId: personal.id });
    const kept = await Promise.all([
      material({ webinarPlanId: webinar.planId }),
      material({ consultationPlanId: orgPlan.id, organizationId: org.id }),
      material({ webinarPlanId: coHosted.id }),
    ]);

    const files = await prisma.$transaction((tx) =>
      scrubProfileFilesTx(tx, host.userId, {
        image: null,
        profileDisplayImage: null,
      }),
    );

    expect(files.documents).toEqual([departing.storagePath]);
    expect(
      await prisma.planMaterial.count({ where: { id: departing.id } }),
    ).toBe(0);
    expect(
      await prisma.planMaterial.count({
        where: { id: { in: kept.map((m) => m.id) } },
      }),
    ).toBe(3);
  });

  it("nulls the profile file columns, deletes verification document rows and collects every path", async () => {
    const host = await seedHost();
    const cover = `covers/${host.consultantProfileId}/${randomUUID()}.jpg`;
    const intro = `intro/${host.consultantProfileId}/${randomUUID()}.mp4`;
    await prisma.consultantProfile.update({
      where: { id: host.consultantProfileId },
      data: {
        coverImagePath: publicObjectUrl(SUPABASE_URL, "profile-media", cover),
        videoIntroPath: publicObjectUrl(SUPABASE_URL, "profile-media", intro),
        videoIntroDurationSeconds: 90,
      },
    });
    const certificatePath = `certifications/${host.userId}/${randomUUID()}.pdf`;
    const certification = await prisma.certification.create({
      data: {
        userId: host.userId,
        name: "Cloud architect",
        issuingOrganization: "Issuer",
        issueDate: new Date("2024-01-01"),
        fileStoragePath: certificatePath,
        fileOriginalName: "cert.pdf",
        fileMimeType: "application/pdf",
        fileSize: 4096,
      },
    });
    const verification = await prisma.consultantProfileVerification.create({
      data: { consultantProfileId: host.consultantProfileId },
    });
    const linked = await verificationDocument({
      uploadedByUserId: host.userId,
      verificationId: verification.id,
    });
    const unlinked = await verificationDocument({
      uploadedByUserId: host.userId,
    });
    const avatar = `avatars/${host.userId}/${randomUUID()}.webp`;

    const files = await prisma.$transaction((tx) =>
      scrubProfileFilesTx(tx, host.userId, {
        image: publicObjectUrl(SUPABASE_URL, "profile-images", avatar),
        profileDisplayImage: "https://lh3.googleusercontent.com/a/photo",
      }),
    );

    expect(files["profile-images"]).toEqual([avatar]);
    expect(files["profile-media"]).toEqual([cover, intro]);
    expect(files.documents.sort()).toEqual(
      [certificatePath, linked.storagePath, unlinked.storagePath].sort(),
    );
    expect(
      await prisma.consultantProfile.findUniqueOrThrow({
        where: { id: host.consultantProfileId },
        select: {
          coverImagePath: true,
          videoIntroPath: true,
          videoIntroDurationSeconds: true,
        },
      }),
    ).toEqual({
      coverImagePath: null,
      videoIntroPath: null,
      videoIntroDurationSeconds: null,
    });
    expect(
      await prisma.certification.findUniqueOrThrow({
        where: { id: certification.id },
        select: { fileStoragePath: true, fileSize: true },
      }),
    ).toEqual({ fileStoragePath: null, fileSize: null });
    expect(
      await prisma.profileVerificationDocument.count({
        where: { id: { in: [linked.id, unlinked.id] } },
      }),
    ).toBe(0);
  });
});

describe("purgeProfileFiles", () => {
  it("lists the owner's folders and deletes what they hold, then finds nothing on a second pass", async () => {
    const host = await seedHost();
    const held = new Map<string, string[]>([
      [`profile-images:avatars/${host.userId}`, ["a.webp"]],
      [`documents:verification/${host.userId}`, ["v.pdf"]],
    ]);
    const list = jest.fn(async (bucket: string, folder: string) => ({
      data: (held.get(`${bucket}:${folder}`) ?? []).map((name) => ({
        id: name,
        name,
      })),
      error: null,
    }));
    jest.mocked(adminStorage).mockReturnValue({
      from: (bucket: string) => ({
        list: (folder: string) => list(bucket, folder),
      }),
    } as unknown as ReturnType<typeof adminStorage>);
    jest.mocked(removeObjects).mockImplementation(async (bucket, paths) => {
      for (const path of paths) {
        const slash = path.lastIndexOf("/");
        held.delete(`${bucket}:${path.slice(0, slash)}`);
      }
      return true;
    });

    expect(await purgeProfileFiles(prisma, host.userId)).toEqual([]);
    expect(removeObjects).toHaveBeenCalledWith("profile-images", [
      `avatars/${host.userId}/a.webp`,
    ]);
    expect(removeObjects).toHaveBeenCalledWith("documents", [
      `verification/${host.userId}/v.pdf`,
    ]);
    jest.mocked(removeObjects).mockClear();

    expect(await purgeProfileFiles(prisma, host.userId)).toEqual([]);
    expect(removeObjects).not.toHaveBeenCalled();
  });
});

describe("decidedDocumentWhere", () => {
  async function decided(
    status: "APPROVED" | "REJECTED" | "PENDING" | "NEEDS_INFO" | "SUPERSEDED",
    decidedDaysAgo: number,
    updatedDaysAgo = decidedDaysAgo,
  ) {
    const host = await seedHost();
    const now = Date.now();
    const verification = await prisma.consultantProfileVerification.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        status,
        reviewedAt: new Date(now - decidedDaysAgo * DAY_MS),
      },
    });
    await prisma.$executeRaw`
      UPDATE "ConsultantProfileVerification"
      SET "updatedAt" = ${new Date(now - updatedDaysAgo * DAY_MS)}
      WHERE id = ${verification.id}`;
    return verificationDocument({
      uploadedByUserId: host.userId,
      verificationId: verification.id,
    });
  }

  it("matches a decision 181 days old and not one 179 days old, nor an open, answered or recently closed request", async () => {
    const due = await Promise.all([
      decided("APPROVED", 181),
      decided("REJECTED", 181),
    ]);
    const kept = await Promise.all([
      decided("APPROVED", 179),
      decided("REJECTED", 179),
      decided("PENDING", 400),
      decided("NEEDS_INFO", 400),
      decided("SUPERSEDED", 400),
      // Closed by the stale-request sweep 170 days ago; its reviewedAt is older.
      decided("REJECTED", 184, 170),
    ]);
    const ids = [...due, ...kept].map((d) => d.id);

    const matched = await prisma.profileVerificationDocument.findMany({
      where: { AND: [decidedDocumentWhere(new Date()), { id: { in: ids } }] },
      select: { id: true },
    });

    expect(matched.map((m) => m.id).sort()).toEqual(
      due.map((d) => d.id).sort(),
    );
  });
});
