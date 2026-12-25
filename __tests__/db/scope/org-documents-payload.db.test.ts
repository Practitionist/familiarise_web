/**
 * GET /api/documents on real Postgres with the real gates: an organisation-wide
 * list names no file and no review note; a participant keeps both.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET } from "../../../app/api/documents/route";
import prisma from "../../../lib/prisma";
import {
  seedOrgWithExpert,
  seedBookedOneToOne,
} from "../enterprise/harness-org";
import { signIn } from "../enterprise/harness-sponsor";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock(
  "next/headers",
  async () =>
    (
      await vi.importActual<typeof import("../harness-signed-in")>(
        "../harness-signed-in",
      )
    ).nextHeadersMock() as typeof import("next/headers"),
);

const FILE = `itr-${randomUUID().slice(0, 8)}.pdf`;
const NOTE = `note-${randomUUID().slice(0, 8)}`;
let orgId = "";
let ownerUserId = "";
let learnerUserId = "";
let expertUserId = "";
let documentId = "";

beforeAll(async () => {
  const org = await seedOrgWithExpert();
  orgId = org.orgId;
  ownerUserId = org.ownerUserId;
  expertUserId = org.host.userId;
  const booking = await seedBookedOneToOne(org.host, orgId);
  learnerUserId = booking.learner.userId;
  await prisma.appointment.update({
    where: { id: booking.appointmentId },
    data: { organizationId: orgId },
  });
  await prisma.orgMembership.create({
    data: {
      userId: learnerUserId,
      organizationId: orgId,
      role: "MEMBER",
      persona: "LEARNER",
      learnerProfileId: booking.learner.learnerProfileId,
    },
  });
  documentId = (
    await prisma.appointmentDocument.create({
      data: {
        appointmentId: booking.appointmentId,
        fileName: FILE,
        originalName: FILE,
        fileSize: 10,
        mimeType: "application/pdf",
        storagePath: `docs/${randomUUID()}`,
        reviewStatus: "NEEDS_REVISION",
        reviewNotes: NOTE,
      },
      select: { id: true },
    })
  ).id;
});

async function list(userId: string, orgScope?: string) {
  signIn(userId);
  const query = orgScope ? `?orgScope=${orgScope}` : "";
  const res = await GET(new NextRequest(`http://localhost/x${query}`));
  expect(res.status).toBe(200);
  const body = await res.json();
  return { body, text: JSON.stringify(body) };
}

describe("GET /api/documents with an organisation scope", () => {
  it("tells an operator that the document exists and its state, not what it says", async () => {
    const { body, text } = await list(ownerUserId, orgId);
    expect(body.items).toMatchObject([
      { id: documentId, reviewStatus: "NEEDS_REVISION" },
    ]);
    expect(body.items[0]).not.toHaveProperty("fileName");
    expect(body.items[0]).not.toHaveProperty("reviewNotes");
    expect(text).not.toContain(FILE);
    expect(text).not.toContain(NOTE);
  });

  it("keeps the name and the note for the participant's own rows", async () => {
    const { text } = await list(learnerUserId, orgId);
    expect(text).toContain(FILE);
    expect(text).toContain(NOTE);
  });

  it("leaves an untagged booking's document on the expert's personal list", async () => {
    await prisma.appointment.updateMany({
      where: { documents: { some: { id: documentId } } },
      data: { organizationId: null },
    });
    const { text } = await list(expertUserId);
    expect(text).toContain(FILE);
    expect(text).toContain(NOTE);
  });
});
