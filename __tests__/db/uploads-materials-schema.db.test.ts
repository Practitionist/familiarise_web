/**
 * The uploads, session-materials and shared-recordings schema on real Postgres:
 * the multipart target CHECK and its one-live-per-session index, the per-session
 * arms of the material CHECK, the plan-keyed batch foreign keys, the 2 GiB
 * product-file cap and the not-self CHECKs.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  type SeededHost,
} from "./booking/harness";

const GIB = 1024 * 1024 * 1024;
const PART = 16 * 1024 * 1024;

async function seedOccurrence(host: SeededHost) {
  // TRIAL needs no parent row under appointment_parent_matches_type.
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "TRIAL" },
    select: { id: true },
  });
  const startsAt = futureAt(9, 10);
  return prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: true,
      consultantProfileId: host.consultantProfileId,
    },
  });
}

async function seedProduct(host: SeededHost) {
  return prisma.digitalProduct.create({
    data: {
      consultantProfileId: host.consultantProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(0),
    },
  });
}

function seedAsset(productId: string, sizeBytes: number) {
  return prisma.digitalProductAsset.create({
    data: {
      productId,
      storageKey: `products/${productId}/${randomUUID()}.pdf`,
      originalName: "guide.pdf",
      mimeType: "application/pdf",
      sizeBytes: BigInt(sizeBytes),
    },
  });
}

function upload(data: Partial<Prisma.MultipartUploadUncheckedCreateInput>) {
  return prisma.multipartUpload.create({
    data: {
      purpose: "SESSION_RECORDING",
      storageKey: `recordings/${randomUUID()}/upload.mp4`,
      r2UploadId: `upload-${randomUUID()}`,
      sizeBytes: BigInt(3 * PART),
      partSizeBytes: PART,
      originalName: "session.mp4",
      expiresAt: new Date(Date.now() + 24 * HOUR_MS),
      ...data,
    },
  });
}

async function seedPlans(host: SeededHost) {
  const classPlan = await prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      consultantProfileId: host.consultantProfileId,
    },
  });
  const webinarPlan = await prisma.webinarPlan.create({
    data: {
      title: "Database tier webinar",
      pricePaise: BigInt(50_000),
      consultantProfileId: host.consultantProfileId,
    },
  });
  const consultationPlan = await prisma.consultationPlan.create({
    data: {
      title: "Database tier consultation",
      pricePaise: BigInt(100_000),
      consultantProfileId: host.consultantProfileId,
    },
  });
  const klass = await prisma.class.create({
    data: { classPlanId: classPlan.id },
  });
  const webinar = await prisma.webinar.create({
    data: { webinarPlanId: webinarPlan.id },
  });
  return { classPlan, webinarPlan, consultationPlan, klass, webinar };
}

function material(data: Partial<Prisma.PlanMaterialUncheckedCreateInput>) {
  const id = randomUUID();
  return prisma.planMaterial.create({
    data: {
      fileName: `${id}.pdf`,
      originalName: "notes.pdf",
      fileSize: 1024,
      mimeType: "application/pdf",
      fileUrl: `plans/${id}.pdf`,
      storagePath: `plans/${id}.pdf`,
      ...data,
    },
  });
}

describe("multipart_upload_target_check", () => {
  it("takes a session recording with its occurrence and recording id, and nothing else", async () => {
    const host = await seedHost();
    const occurrence = await seedOccurrence(host);
    const asset = await seedAsset((await seedProduct(host)).id, 1024);
    const recordingId = randomUUID();

    await expect(
      upload({ occurrenceId: occurrence.id, recordingId }),
    ).resolves.toMatchObject({
      purpose: "SESSION_RECORDING",
      status: "OPEN",
      occurrenceId: occurrence.id,
      recordingId,
      productAssetId: null,
    });
    await expect(upload({ occurrenceId: occurrence.id })).rejects.toThrow(
      /multipart_upload_target_check/,
    );
    await expect(
      upload({
        occurrenceId: occurrence.id,
        recordingId: randomUUID(),
        productAssetId: asset.id,
      }),
    ).rejects.toThrow(/multipart_upload_target_check/);
  });

  it("takes a product file with its asset and no occurrence", async () => {
    const host = await seedHost();
    const occurrence = await seedOccurrence(host);
    const product = await seedProduct(host);
    const asset = await seedAsset(product.id, 1024);

    await expect(
      upload({ purpose: "PRODUCT_ASSET", productAssetId: asset.id }),
    ).resolves.toMatchObject({
      purpose: "PRODUCT_ASSET",
      productAssetId: asset.id,
      occurrenceId: null,
    });
    const other = await seedAsset(product.id, 1024);
    await expect(
      upload({
        purpose: "PRODUCT_ASSET",
        productAssetId: other.id,
        occurrenceId: occurrence.id,
      }),
    ).rejects.toThrow(/multipart_upload_target_check/);
    await expect(upload({ purpose: "PRODUCT_ASSET" })).rejects.toThrow(
      /multipart_upload_target_check/,
    );
  });

  it("refuses a product file that carries a recording id", async () => {
    const host = await seedHost();
    const product = await seedProduct(host);
    const asset = await seedAsset(product.id, 1024);
    const other = await seedAsset(product.id, 1024);

    await expect(
      upload({
        purpose: "PRODUCT_ASSET",
        productAssetId: asset.id,
        recordingId: randomUUID(),
      }),
    ).rejects.toThrow(/multipart_upload_target_check/);
    await expect(
      upload({ purpose: "PRODUCT_ASSET", productAssetId: other.id }),
    ).resolves.toMatchObject({ productAssetId: other.id, recordingId: null });
  });

  it("bounds the size to 1 byte..2 GiB and the part to at least 5 MiB", async () => {
    const host = await seedHost();
    const product = await seedProduct(host);
    const asset = await seedAsset(product.id, 1024);
    const productUpload = (
      data: Partial<Prisma.MultipartUploadUncheckedCreateInput>,
    ) =>
      upload({ purpose: "PRODUCT_ASSET", productAssetId: asset.id, ...data });

    await expect(productUpload({ sizeBytes: BigInt(0) })).rejects.toThrow(
      /multipart_upload_target_check/,
    );
    await expect(
      productUpload({ sizeBytes: BigInt(2 * GIB + 1) }),
    ).rejects.toThrow(/multipart_upload_target_check/);
    await expect(
      productUpload({ partSizeBytes: 5 * 1024 * 1024 - 1 }),
    ).rejects.toThrow(/multipart_upload_target_check/);
    await expect(
      productUpload({ sizeBytes: BigInt(2 * GIB) }),
    ).resolves.toMatchObject({ sizeBytes: 2 * GIB });
  });
});

describe("multipart_upload_one_live_per_occurrence", () => {
  it("allows one open or assembled upload per session, and another once it settles", async () => {
    const host = await seedHost();
    const occurrence = await seedOccurrence(host);
    const session = () =>
      upload({ occurrenceId: occurrence.id, recordingId: randomUUID() });

    const first = await session();
    await expect(session()).rejects.toThrow(
      /multipart_upload_one_live_per_occurrence/,
    );
    await prisma.multipartUpload.update({
      where: { id: first.id },
      data: { status: "ASSEMBLED" },
    });
    await expect(session()).rejects.toThrow(
      /multipart_upload_one_live_per_occurrence/,
    );
    await prisma.multipartUpload.update({
      where: { id: first.id },
      data: { status: "ABORTED" },
    });
    await expect(session()).resolves.toMatchObject({
      occurrenceId: occurrence.id,
      status: "OPEN",
    });
  });
});

describe("PlanMaterial_single_plan_fk_check", () => {
  it("takes a session ordinal only from 1 and only on a webinar or class plan", async () => {
    const host = await seedHost();
    const { classPlan, consultationPlan } = await seedPlans(host);

    await expect(
      material({ classPlanId: classPlan.id, sessionOrdinal: 1 }),
    ).resolves.toMatchObject({ classPlanId: classPlan.id, sessionOrdinal: 1 });
    await expect(
      material({ classPlanId: classPlan.id, sessionOrdinal: 0 }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
    await expect(
      material({ consultationPlanId: consultationPlan.id, sessionOrdinal: 1 }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
  });

  it("narrows to a class only on a class plan's session row", async () => {
    const host = await seedHost();
    const { classPlan, webinarPlan, klass } = await seedPlans(host);

    await expect(
      material({
        classPlanId: classPlan.id,
        sessionOrdinal: 2,
        classId: klass.id,
      }),
    ).resolves.toMatchObject({ classId: klass.id, sessionOrdinal: 2 });
    await expect(
      material({ classPlanId: classPlan.id, classId: klass.id }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
    await expect(
      material({
        webinarPlanId: webinarPlan.id,
        sessionOrdinal: 1,
        classId: klass.id,
      }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
  });

  it("narrows to a webinar only on a webinar plan's session row", async () => {
    const host = await seedHost();
    const { classPlan, webinarPlan, webinar } = await seedPlans(host);

    await expect(
      material({
        webinarPlanId: webinarPlan.id,
        sessionOrdinal: 1,
        webinarId: webinar.id,
      }),
    ).resolves.toMatchObject({ webinarId: webinar.id, sessionOrdinal: 1 });
    await expect(
      material({ webinarPlanId: webinarPlan.id, webinarId: webinar.id }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
    await expect(
      material({
        classPlanId: classPlan.id,
        sessionOrdinal: 1,
        webinarId: webinar.id,
      }),
    ).rejects.toThrow(/PlanMaterial_single_plan_fk_check/);
  });

  it("refuses a class of another class plan and takes one of its own", async () => {
    const host = await seedHost();
    const { classPlan, klass } = await seedPlans(host);
    const other = await seedPlans(host);

    // A foreign-key failure, not the CHECK: the row is well formed but names a batch of another plan.
    await expect(
      material({
        classPlanId: classPlan.id,
        sessionOrdinal: 1,
        classId: other.klass.id,
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      material({
        classPlanId: other.classPlan.id,
        sessionOrdinal: 1,
        classId: other.klass.id,
      }),
    ).resolves.toMatchObject({
      classPlanId: other.classPlan.id,
      classId: other.klass.id,
    });
    await expect(
      material({
        classPlanId: classPlan.id,
        sessionOrdinal: 1,
        classId: klass.id,
      }),
    ).resolves.toMatchObject({ classPlanId: classPlan.id, classId: klass.id });
  });

  it("refuses a webinar of another webinar plan and takes one of its own", async () => {
    const host = await seedHost();
    const { webinarPlan, webinar } = await seedPlans(host);
    const other = await seedPlans(host);

    await expect(
      material({
        webinarPlanId: webinarPlan.id,
        sessionOrdinal: 1,
        webinarId: other.webinar.id,
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      material({
        webinarPlanId: other.webinarPlan.id,
        sessionOrdinal: 1,
        webinarId: other.webinar.id,
      }),
    ).resolves.toMatchObject({
      webinarPlanId: other.webinarPlan.id,
      webinarId: other.webinar.id,
    });
    await expect(
      material({
        webinarPlanId: webinarPlan.id,
        sessionOrdinal: 1,
        webinarId: webinar.id,
      }),
    ).resolves.toMatchObject({
      webinarPlanId: webinarPlan.id,
      webinarId: webinar.id,
    });
  });

  it("still takes a plan-level row and refuses one with no plan", async () => {
    const host = await seedHost();
    const { consultationPlan } = await seedPlans(host);

    await expect(
      material({ consultationPlanId: consultationPlan.id }),
    ).resolves.toMatchObject({ sessionOrdinal: null, isStorageMissing: false });
    await expect(material({})).rejects.toThrow(
      /PlanMaterial_single_plan_fk_check/,
    );
  });
});

describe("digital_product_asset_size_cap", () => {
  it("takes a file of 2 GiB and refuses one byte more", async () => {
    const host = await seedHost();
    const product = await seedProduct(host);

    await expect(seedAsset(product.id, 2 * GIB)).resolves.toMatchObject({
      sizeBytes: 2 * GIB,
    });
    await expect(seedAsset(product.id, 2 * GIB + 1)).rejects.toThrow(
      /digital_product_asset_size_cap/,
    );
  });
});

describe("shared recordings are never self", () => {
  it("lets a class share another class's recordings, never its own", async () => {
    const host = await seedHost();
    const { classPlan, klass } = await seedPlans(host);
    const later = await prisma.class.create({
      data: { classPlanId: classPlan.id },
    });

    await expect(
      prisma.class.update({
        where: { id: later.id },
        data: { sharedRecordingsFromId: klass.id },
      }),
    ).resolves.toMatchObject({ sharedRecordingsFromId: klass.id });
    await expect(
      prisma.class.update({
        where: { id: klass.id },
        data: { sharedRecordingsFromId: klass.id },
      }),
    ).rejects.toThrow(/class_shared_recordings_not_self/);
  });

  it("lets a webinar share another webinar's recordings, never its own", async () => {
    const host = await seedHost();
    const { webinarPlan, webinar } = await seedPlans(host);
    const later = await prisma.webinar.create({
      data: { webinarPlanId: webinarPlan.id },
    });

    await expect(
      prisma.webinar.update({
        where: { id: later.id },
        data: { sharedRecordingsFromId: webinar.id },
      }),
    ).resolves.toMatchObject({ sharedRecordingsFromId: webinar.id });
    await expect(
      prisma.webinar.update({
        where: { id: webinar.id },
        data: { sharedRecordingsFromId: webinar.id },
      }),
    ).rejects.toThrow(/webinar_shared_recordings_not_self/);
  });
});
