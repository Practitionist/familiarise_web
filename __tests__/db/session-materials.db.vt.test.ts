/**
 * Session materials on real Postgres: who may open a file scoped to the whole
 * offering, one session or one batch, through the readers and the download
 * route; the booking view per batch; and the per-scope cap under the plan lock.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { ParticipantStatus } from "@prisma/client";
import prisma from "../../lib/prisma";
import { authorizePlanMaterial } from "../../lib/documents/file-access";
import { readBookingMaterials } from "../../lib/plans/booking-materials";
import { GET as download } from "../../app/api/plans/materials/[materialId]/download/route";
import {
  handleUpdateMaterial,
  handleUploadMaterial,
  type PlanMaterialsConfig,
} from "../../app/api/plans/shared/materials-handler";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  type SeededHost,
} from "./booking/harness";
import { sessionUser } from "./booking/harness-session.vt";
import { seedUser } from "./seed";

vi.mock("../../lib/auth-server", async () => {
  const { sessionUser: viewer } = await vi.importActual<
    typeof import("./booking/harness-session.vt")
  >("./booking/harness-session.vt");
  return {
    getSession: async () => (viewer.current ? { user: viewer.current } : null),
  };
});
vi.mock("../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./booking/harness-session.vt")>(
      "./booking/harness-session.vt",
    )
  ).rateLimitOff(),
);
vi.mock("../../lib/documents/storage-verify", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/documents/storage-verify")
  >("../../lib/documents/storage-verify")),
  verifyDirectUploadedObject: vi.fn(async function () {
    return {
      ok: true,
      fileName: "upload.pdf",
      fileSize: 1024,
      mimeType: "application/pdf",
    };
  }),
}));
// Each commit claims and publishes its own fresh copy, and a read answers as storage being down; storage itself is never reached.
vi.mock("../../lib/supabase-storage-core", async () => ({
  ...(await vi.importActual<typeof import("../../lib/supabase-storage-core")>(
    "../../lib/supabase-storage-core",
  )),
  supabaseAdmin: {
    storage: {
      from: () => ({
        copy: async (_from: string, to: string) => ({
          data: { path: to },
          error: null,
        }),
        info: async () => ({ data: null, error: { status: 503 } }),
      }),
    },
  },
  ensureBucketExists: async () => true,
  deleteAsset: async () => true,
}));

const CLASS_CONFIG: PlanMaterialsConfig = {
  planType: "class",
  planIdField: "classPlanId",
  planModel: "classPlan",
};

async function seedBatch(
  host: SeededHost,
  classPlanId: string,
  firstDay: number,
) {
  const startsAt = futureAt(firstDay, 9);
  const batch = await prisma.class.create({
    data: {
      classPlanId,
      status: "SCHEDULED",
      schedulingPeriodStartsAt: startsAt,
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: batch.id },
  });
  for (let ordinal = 1; ordinal <= 4; ordinal += 1) {
    const at = futureAt(firstDay + (ordinal - 1) * 7, 9);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal,
        startsAt: at,
        endsAt: new Date(at.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
      },
    });
  }
  return { classId: batch.id, appointmentId: appointment.id };
}

async function seat(
  appointmentId: string,
  status: ParticipantStatus = "CONFIRMED",
) {
  const { userId } = await seedUser("USER", "learner");
  await prisma.learnerProfile.create({ data: { userId } });
  await prisma.appointmentParticipant.create({
    data: { appointmentId, userId, role: "LEARNER", status },
  });
  return userId;
}

function material(
  classPlanId: string,
  organizationId: string,
  scope: { sessionOrdinal?: number; classId?: string } = {},
) {
  const id = randomUUID();
  return prisma.planMaterial.create({
    data: {
      id,
      fileName: `${id}.pdf`,
      originalName: `${id}.pdf`,
      fileSize: 1024,
      mimeType: "application/pdf",
      storagePath: `plans/class-plans/${classPlanId}/${id}.pdf`,
      classPlanId,
      organizationId,
      ...scope,
    },
  });
}

/** A class plan of 4 sessions with batches A and B, every kind of viewer, and four files. */
async function seedMatrix() {
  const host = await seedHost();
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
  });
  const plan = await prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      totalSessions: 4,
      expertProfileId: host.expertProfileId,
      organizationId: org.id,
      classContents: {
        create: [1, 2, 3, 4].map((order) => ({
          title: `Topic ${order}`,
          description: "A session.",
          order,
          hoursAllotted: 1,
        })),
      },
    },
  });
  await prisma.orgMembership.create({
    data: {
      userId: host.userId,
      organizationId: org.id,
      role: "MEMBER",
      persona: "EXPERT",
      expertProfileId: host.expertProfileId,
    },
  });
  const a = await seedBatch(host, plan.id, 3);
  const b = await seedBatch(host, plan.id, 40);
  const cohost = await seedHost();
  const invite = await prisma.collaborator.create({
    data: {
      expertProfileId: cohost.expertProfileId,
      collaboratorType: "CLASS",
      classPlanId: plan.id,
      role: "CO_INSTRUCTOR",
      tier: "PRESENTER",
      revenueShareBps: 1000,
    },
  });
  await prisma.collaborator.update({
    where: { id: invite.id },
    data: { status: "ACCEPTED" },
  });
  const { userId: orgManager } = await seedUser("USER", "learner");
  await prisma.orgMembership.create({
    data: { userId: orgManager, organizationId: org.id, role: "MANAGER" },
  });
  const viewers = {
    owner: host.userId,
    cohost: cohost.userId,
    orgManager,
    learnerA: await seat(a.appointmentId),
    learnerB: await seat(b.appointmentId),
    releasedA: await seat(a.appointmentId, "CANCELLED"),
    refundedA: await seat(a.appointmentId, "REFUNDED"),
    stranger: (await seedUser("USER", "learner")).userId,
  };
  const files = {
    whole: await material(plan.id, org.id),
    s2All: await material(plan.id, org.id, { sessionOrdinal: 2 }),
    s2A: await material(plan.id, org.id, {
      sessionOrdinal: 2,
      classId: a.classId,
    }),
    s2B: await material(plan.id, org.id, {
      sessionOrdinal: 2,
      classId: b.classId,
    }),
  };
  return { host, org, plan, a, b, viewers, files };
}

type Viewer = keyof Awaited<ReturnType<typeof seedMatrix>>["viewers"];
type File = keyof Awaited<ReturnType<typeof seedMatrix>>["files"];

const MATRIX: Record<Viewer, Record<File, boolean>> = {
  owner: { whole: true, s2All: true, s2A: true, s2B: true },
  cohost: { whole: true, s2All: true, s2A: true, s2B: true },
  orgManager: { whole: true, s2All: true, s2A: true, s2B: true },
  learnerA: { whole: true, s2All: true, s2A: true, s2B: false },
  learnerB: { whole: true, s2All: true, s2A: false, s2B: true },
  releasedA: { whole: false, s2All: false, s2A: false, s2B: false },
  refundedA: { whole: false, s2All: false, s2A: false, s2B: false },
  stranger: { whole: false, s2All: false, s2A: false, s2B: false },
};

const cells = (Object.keys(MATRIX) as Viewer[]).flatMap((viewer) =>
  (Object.keys(MATRIX[viewer]) as File[]).map(
    (file) => [viewer, file, MATRIX[viewer][file]] as const,
  ),
);

let seeded: Awaited<ReturnType<typeof seedMatrix>>;
beforeAll(async () => {
  seeded = await seedMatrix();
});
afterEach(() => {
  sessionUser.current = null;
});

describe("per-session material access", () => {
  it.each(cells)(
    "%s opening the %s file: allowed %s",
    async (viewer, file, allowed) => {
      const userId = seeded.viewers[viewer];
      const materialId = seeded.files[file].id;
      const access = await authorizePlanMaterial(userId, materialId);
      expect(access.ok).toBe(allowed);

      // The route signs only what the reader allows; storage is stubbed, so an allowed file answers 503.
      sessionUser.current = { id: userId };
      const response = await download(
        new Request(
          `http://localhost/api/plans/materials/${materialId}/download`,
        ),
        { params: Promise.resolve({ materialId }) },
      );
      expect(response.status).toBe(allowed ? 503 : 404);
      expect((await response.json()).code).toBe(
        allowed ? "STORAGE_UNAVAILABLE" : "NOT_FOUND",
      );
    },
  );

  it("answers a missing object as STORAGE_MISSING to a reader and not found to anyone else", async () => {
    const gone = await material(seeded.plan.id, seeded.org.id, {
      sessionOrdinal: 1,
      classId: seeded.a.classId,
    });
    await prisma.planMaterial.update({
      where: { id: gone.id },
      data: { isStorageMissing: true },
    });
    const as = async (userId: string) => {
      sessionUser.current = { id: userId };
      const res = await download(
        new Request(`http://localhost/api/plans/materials/${gone.id}/download`),
        { params: Promise.resolve({ materialId: gone.id }) },
      );
      return [res.status, (await res.json()).code];
    };
    try {
      expect(await as(seeded.viewers.learnerA)).toEqual([
        404,
        "STORAGE_MISSING",
      ]);
      expect(await as(seeded.viewers.owner)).toEqual([404, "STORAGE_MISSING"]);
      expect(await as(seeded.viewers.learnerB)).toEqual([404, "NOT_FOUND"]);
    } finally {
      await prisma.planMaterial.delete({ where: { id: gone.id } });
    }
  });
});

describe("readBookingMaterials", () => {
  const ids = (view: Awaited<ReturnType<typeof readBookingMaterials>>) => ({
    whole: view?.materials.map((m) => m.id) ?? [],
    sessions: (view?.sessions ?? []).map((s) => ({
      ordinal: s.ordinal,
      label: s.label,
      scheduled: s.scheduled,
      ids: s.materials.map((m) => m.id),
    })),
  });

  it("gives a batch A learner the whole-offering, every-batch and batch A files, never batch B's", async () => {
    const { files, viewers, a } = seeded;
    const view = await readBookingMaterials(a.appointmentId, viewers.learnerA);
    expect(ids(view)).toEqual({
      whole: [files.whole.id],
      sessions: [
        {
          ordinal: 2,
          label: "Session 2 · Topic 2",
          scheduled: true,
          ids: [files.s2All.id, files.s2A.id],
        },
      ],
    });
    const occurrence = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: a.appointmentId, ordinal: 2 },
      select: { id: true },
    });
    expect(view?.sessions[0]?.occurrenceId).toBe(occurrence.id);
  });

  it("gives a batch B learner batch B's files on their own booking and nothing scoped to A", async () => {
    const { files, viewers, a, b } = seeded;
    const own = await readBookingMaterials(b.appointmentId, viewers.learnerB);
    expect(ids(own).sessions[0]?.ids).toEqual([files.s2All.id, files.s2B.id]);
    const other = await readBookingMaterials(a.appointmentId, viewers.learnerB);
    expect(ids(other).sessions.flatMap((s) => s.ids)).not.toContain(
      files.s2A.id,
    );
    expect(ids(other).sessions.flatMap((s) => s.ids)).not.toContain(
      files.s2B.id,
    );
  });

  it("hides a session past the plan's session count from learners and flags it for the host", async () => {
    const { plan, org, a, viewers } = seeded;
    const late = await material(plan.id, org.id, { sessionOrdinal: 4 });
    await prisma.classPlan.update({
      where: { id: plan.id },
      data: { totalSessions: 3 },
    });
    try {
      const learner = await readBookingMaterials(
        a.appointmentId,
        viewers.learnerA,
      );
      expect(ids(learner).sessions.flatMap((s) => s.ids)).not.toContain(
        late.id,
      );
      const host = await readBookingMaterials(a.appointmentId, viewers.owner);
      expect(ids(host).sessions.find((s) => s.ordinal === 4)).toEqual({
        ordinal: 4,
        label: "Session 4 · Topic 4",
        scheduled: false,
        ids: [late.id],
      });
    } finally {
      await prisma.classPlan.update({
        where: { id: plan.id },
        data: { totalSessions: 4 },
      });
      await prisma.planMaterial.delete({ where: { id: late.id } });
    }
  });
});

describe("the per-session cap under the plan lock", () => {
  const commitAs = (userId: string, planId: string, classId: string) => {
    sessionUser.current = { id: userId };
    return handleUploadMaterial(
      new Request("http://localhost/api/plans/classes/x/materials", {
        method: "POST",
        body: JSON.stringify({
          storagePath: `plans/class-plans/${planId}/${randomUUID()}.pdf`,
          originalName: "Handout.pdf",
          mimeType: "application/pdf",
          fileSize: 1024,
          scope: { sessionOrdinal: 3, classId },
        }),
      }),
      planId,
      CLASS_CONFIG,
    );
  };

  it("lets one of two concurrent commits take the tenth slot and refuses the other", async () => {
    const { plan, org, a, viewers } = seeded;
    for (let i = 0; i < 9; i += 1) {
      await material(plan.id, org.id, {
        sessionOrdinal: 3,
        classId: a.classId,
      });
    }
    const [first, second] = await Promise.all([
      commitAs(viewers.owner, plan.id, a.classId),
      commitAs(viewers.owner, plan.id, a.classId),
    ]);
    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const refused = first.status === 409 ? first : second;
    expect((await refused.json()).code).toBe("SESSION_MATERIAL_LIMIT_REACHED");
    expect(
      await prisma.planMaterial.count({
        where: { classPlanId: plan.id, sessionOrdinal: 3, classId: a.classId },
      }),
    ).toBe(10);
  });

  it("refuses a move into a full scope and leaves the file where it was", async () => {
    const { host, plan, org, files, viewers, a } = seeded;
    const full = await seedBatch(host, plan.id, 80);
    for (let i = 0; i < 10; i += 1) {
      await material(plan.id, org.id, {
        sessionOrdinal: 3,
        classId: full.classId,
      });
    }
    sessionUser.current = { id: viewers.owner };
    const res = await handleUpdateMaterial(
      new Request(`http://localhost/api/plans/materials/${files.s2A.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          scope: { sessionOrdinal: 3, classId: full.classId },
        }),
      }),
      files.s2A.id,
    );
    expect(res.status).toBe(409);
    const row = await prisma.planMaterial.findUniqueOrThrow({
      where: { id: files.s2A.id },
      select: { sessionOrdinal: true, classId: true },
    });
    expect(row).toEqual({ sessionOrdinal: 2, classId: a.classId });
  });
});
