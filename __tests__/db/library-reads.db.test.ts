/**
 * The Documents and Recordings library reads on real Postgres: search by plan
 * title, person, file name and recording title; totals and paging after the
 * retention and status filters; sort and organise; and the four viewers.
 */
import { randomUUID } from "node:crypto";
import type { DocumentReviewStatus, RecordingStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import prisma from "../../lib/prisma";
import {
  readDocumentLibrary,
  type LibraryOwner,
} from "../../lib/data/document-library";
import { readRecordingLibrary } from "../../lib/data/recording-library";
import { parseLibraryQuery } from "../../lib/library/library-query";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededHost,
  type SeededLearner,
} from "./booking/harness";

const DAY = 24 * HOUR_MS;
const EXPERT = { kind: "personal", side: "expert" } as const;
const LEARNER = { kind: "personal", side: "learner" } as const;

const query = (qs = "") => {
  const sp = new URLSearchParams(qs);
  return parseLibraryQuery((k) => sp.get(k));
};
const documents = (userId: string, qs = "", owner: LibraryOwner = EXPERT) =>
  readDocumentLibrary({ userId, owner, query: query(qs) });
const recordings = (userId: string, qs = "", owner: LibraryOwner = EXPERT) =>
  readRecordingLibrary({ userId, owner, query: query(qs) });
const ids = (page: { groups: { session: { appointmentId: string } }[] }) =>
  page.groups.map((g) => g.session.appointmentId);
const sorted = (page: Parameters<typeof ids>[0]) => ids(page).sort();

const rename = (userId: string, name: string) =>
  prisma.user.update({ where: { id: userId }, data: { name } });

/** A host and two learners, with one hour slot per booking so none overlap. */
async function world() {
  const host = await seedHost();
  const zed = await seedLearner();
  const amir = await seedLearner();
  await rename(host.userId, "Angela Anderson");
  await rename(zed.userId, "Zed Learner");
  await rename(amir.userId, "Amir Learner");
  let slot = 0;
  /** A distinct past hour `daysAgo` days back. */
  const past = (daysAgo = 2) => {
    slot += 1;
    const startsAt = new Date(Date.now() - daysAgo * DAY - slot * 2 * HOUR_MS);
    return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  };
  return { host, zed, amir, past };
}
type World = Awaited<ReturnType<typeof world>>;

async function consultation(
  w: World,
  learner: SeededLearner,
  title: string,
  opts: { daysAgo?: number; org?: string; host?: SeededHost } = {},
) {
  const booking = await seedOneToOne(
    "consultation",
    opts.host ?? w.host,
    learner,
    w.past(opts.daysAgo),
    { status: "APPROVED", isTentative: false },
  );
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { title, organizationId: opts.org },
  });
  if (opts.org) {
    await prisma.appointment.update({
      where: { id: booking.appointmentId },
      data: { organizationId: opts.org },
    });
  }
  return booking;
}

async function trial(w: World, learner: SeededLearner, title: string) {
  const window = w.past();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title,
      pricePaise: BigInt(0),
      expertProfileId: w.host.expertProfileId,
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "TRIAL" },
  });
  await prisma.trial.create({
    data: {
      status: "SCHEDULED",
      learnerProfileId: learner.learnerProfileId,
      expertProfileId: w.host.expertProfileId,
      mentorshipPlanId: plan.id,
      appointmentId: appointment.id,
    },
  });
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...window,
      expertProfileId: w.host.expertProfileId,
    },
  });
  return { appointmentId: appointment.id, occurrenceId: occurrence.id };
}

const document = (
  appointmentId: string,
  name: string,
  opts: { day?: number; reviewStatus?: DocumentReviewStatus } = {},
) =>
  prisma.appointmentDocument.create({
    data: {
      appointmentId,
      fileName: `${randomUUID()}.pdf`,
      originalName: name,
      fileSize: 10,
      mimeType: "application/pdf",
      storagePath: `documents/${randomUUID()}.pdf`,
      reviewStatus: opts.reviewStatus ?? "PENDING",
      uploadedAt: new Date(Date.UTC(2026, 0, opts.day ?? 1, 10)),
    },
  });

async function recording(
  occurrenceId: string,
  title: string,
  opts: { status?: RecordingStatus; minutes?: number } = {},
) {
  const meeting = await prisma.meeting.upsert({
    where: { appointmentOccurrenceId: occurrenceId },
    create: {
      appointmentOccurrenceId: occurrenceId,
      streamCallId: `occurrence-${occurrenceId}`,
    },
    update: {},
  });
  return prisma.recording.create({
    data: {
      meetingId: meeting.id,
      title,
      durationInMinutes: opts.minutes ?? 30,
      recordedAt: new Date(Date.now() - DAY),
      status: opts.status ?? "READY",
    },
  });
}

async function group(
  w: World,
  kind: "WEBINAR" | "CLASS",
  title: string,
  learners: SeededLearner[],
) {
  const plan = {
    title,
    pricePaise: BigInt(10_000),
    expertProfileId: w.host.expertProfileId,
  };
  const link =
    kind === "WEBINAR"
      ? {
          webinarId: (
            await prisma.webinar.create({
              data: {
                webinarPlanId: (await prisma.webinarPlan.create({ data: plan }))
                  .id,
              },
            })
          ).id,
        }
      : {
          classId: (
            await prisma.class.create({
              data: {
                classPlanId: (await prisma.classPlan.create({ data: plan })).id,
              },
            })
          ).id,
        };
  const appointment = await prisma.appointment.create({
    data: { appointmentType: kind, ...link },
  });
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...w.past(),
      expertProfileId: w.host.expertProfileId,
    },
  });
  await prisma.appointmentParticipant.createMany({
    data: learners.map((l) => ({
      appointmentId: appointment.id,
      userId: l.userId,
      role: "LEARNER" as const,
      status: "CONFIRMED" as const,
      createdAt: new Date(Date.now() - 30 * DAY),
    })),
  });
  return { appointmentId: appointment.id, occurrenceId: occurrence.id };
}

async function extraSession(w: World, parentAppointmentId: string) {
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "EXTRA_SESSION",
      extraOfAppointmentId: parentAppointmentId,
    },
  });
  const occurrence = await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      ...w.past(),
      expertProfileId: w.host.expertProfileId,
    },
  });
  return { appointmentId: appointment.id, occurrenceId: occurrence.id };
}

const seedOrg = () =>
  prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
  });

describe("documents search", () => {
  it("finds a booking by plan title, the other person or a file name, per side", async () => {
    const w = await world();
    const career = await consultation(w, w.zed, "Career chat");
    const tax = await consultation(w, w.amir, "Tax review");
    await document(career.appointmentId, "resume.pdf");
    await document(tax.appointmentId, "return-2026.pdf");
    await document(tax.appointmentId, "notes.pdf");

    const found = async (who: string, q: string, owner: LibraryOwner) =>
      ids(await documents(who, `q=${encodeURIComponent(q)}`, owner));

    const h = w.host.userId;
    expect(await found(h, "CAREER", EXPERT)).toEqual([career.appointmentId]);
    expect(await found(h, "amir", EXPERT)).toEqual([tax.appointmentId]);
    // A booking found by its person keeps every file; one found by a file name, that file.
    const files = async (q: string) =>
      (await documents(h, `q=${q}`)).groups[0]!.files.map(
        (f) => f.title,
      ).sort();
    expect(await files("amir")).toEqual(["notes.pdf", "return-2026.pdf"]);
    expect(await files("return-2026")).toEqual(["return-2026.pdf"]);
    expect(await found(h, "return-2026", EXPERT)).toEqual([tax.appointmentId]);
    expect(await found(h, "angela", EXPERT)).toEqual([]);
    expect(await found(h, "no such thing", EXPERT)).toEqual([]);
    expect(await found(w.zed.userId, "angela", LEARNER)).toEqual([
      career.appointmentId,
    ]);
    expect(await found(w.zed.userId, "zed", LEARNER)).toEqual([]);
    expect(await found(w.zed.userId, "resume", LEARNER)).toEqual([
      career.appointmentId,
    ]);
    // Another viewer's bookings never answer.
    expect(await found(w.zed.userId, "tax", LEARNER)).toEqual([]);
  });

  it("finds a plan material by name, and lists the people on the other side", async () => {
    const w = await world();
    const career = await consultation(w, w.zed, "Career chat");
    await document(career.appointmentId, "resume.pdf");
    await prisma.planMaterial.create({
      data: {
        consultationPlanId: career.planId,
        fileName: "pack.pdf",
        originalName: "starter-pack.pdf",
        fileSize: 10,
        mimeType: "application/pdf",
        storagePath: `materials/${randomUUID()}.pdf`,
      },
    });

    const page = await documents(w.host.userId, "q=starter");
    expect(ids(page)).toEqual([career.appointmentId]);
    expect(page.groups[0]!.files).toEqual([]);
    expect(page.groups[0]!.materials?.map((m) => m.title)).toEqual([
      "starter-pack.pdf",
    ]);
    expect(page.facets?.people).toEqual([
      { id: w.zed.userId, name: "Zed Learner" },
    ]);
    const byPerson = await documents(w.host.userId, `person=${w.amir.userId}`);
    expect(ids(byPerson)).toEqual([]);
  });
});

describe("documents totals and paging", () => {
  it("counts only what is shown after retention and status, across pages", async () => {
    const w = await world();
    const h = w.host.userId;
    const kept: string[] = [];
    for (let day = 1; day <= 12; day++) {
      const b = await consultation(w, w.zed, `Session ${day}`);
      await document(b.appointmentId, `file-${day}.pdf`, { day });
      kept.push(b.appointmentId);
    }
    const purged = await consultation(w, w.zed, "Old", { daysAgo: 900 });
    await document(purged.appointmentId, "old.pdf", { day: 25 });
    const done = await consultation(w, w.amir, "Signed off");
    await document(done.appointmentId, "ok.pdf", {
      day: 20,
      reviewStatus: "APPROVED",
    });

    const first = await documents(h, "status=your-turn");
    expect(first.total).toBe(12);
    expect(ids(first)).toEqual(kept.slice(2).reverse());
    expect(ids(await documents(h, "status=your-turn&page=2"))).toEqual([
      kept[1],
      kept[0],
    ]);
    const finished = await documents(h, "status=done");
    expect([ids(finished), finished.total]).toEqual([[done.appointmentId], 1]);
    expect((await documents(h)).total).toBe(13);
  });
});

describe("documents sort and organise", () => {
  it("orders by latest activity, oldest first or by person, and keeps types together", async () => {
    const w = await world();
    const h = w.host.userId;
    const oldZed = await consultation(w, w.zed, "One");
    const trialAmir = await trial(w, w.amir, "Intro");
    const newZed = await consultation(w, w.zed, "Two");
    await document(oldZed.appointmentId, "a.pdf", { day: 2 });
    await document(trialAmir.appointmentId, "b.pdf", { day: 9 });
    await document(newZed.appointmentId, "c.pdf", { day: 5 });
    const [o, t, n] = [oldZed, trialAmir, newZed].map((b) => b.appointmentId);

    expect(ids(await documents(h))).toEqual([t, n, o]);
    expect(ids(await documents(h, "sort=oldest"))).toEqual([o, n, t]);
    expect(ids(await documents(h, "sort=person"))).toEqual([t, n, o]);
    const byType = await documents(h, "organise=type");
    expect(ids(byType)).toEqual([n, o, t]);
    expect(byType.typeCounts).toEqual({ CONSULTATION: 2, TRIAL: 1 });
    expect(ids(await documents(h, "kind=TRIAL"))).toEqual([t]);
  });
});

describe("recordings", () => {
  it("names the learner or the audience to a host, sorts, organises and searches", async () => {
    const w = await world();
    const h = w.host.userId;
    const career = await consultation(w, w.zed, "Career chat");
    await recording(career.occurrenceId, "career file");
    const webinar = await group(w, "WEBINAR", "Launch night", [w.zed, w.amir]);
    await recording(webinar.occurrenceId, "keynote take");
    const intro = await trial(w, w.amir, "Intro call");
    await recording(intro.occurrenceId, "intro file");
    const unrecorded = await consultation(w, w.zed, "Nothing kept");
    const [c, wb, t] = [career, webinar, intro].map((b) => b.appointmentId);

    const all = await recordings(h);
    expect(sorted(all)).toEqual([c, wb, t].sort());
    expect(ids(all)).not.toContain(unrecorded.appointmentId);
    const named = Object.fromEntries(
      all.groups.map((g) => [
        g.session.appointmentId,
        g.session.counterpartName,
      ]),
    );
    expect(named).toEqual({
      [c]: "Zed Learner",
      [wb]: "2 learners",
      [t]: "Amir Learner",
    });

    // Sessions are one hour slot apart, so the first seeded is the latest.
    expect(ids(all)).toEqual([c, wb, t]);
    expect(ids(await recordings(h, "sort=oldest"))).toEqual([t, wb, c]);
    expect(ids(await recordings(h, "sort=person"))).toEqual([t, c, wb]);
    const byType = await recordings(h, "organise=type");
    expect(ids(byType)).toEqual([c, t, wb]);
    expect(byType.typeCounts).toEqual({
      CONSULTATION: 1,
      TRIAL: 1,
      WEBINAR: 1,
    });

    const found = async (
      who: string,
      q: string,
      owner: LibraryOwner = EXPERT,
    ) => sorted(await recordings(who, `q=${q}`, owner));
    expect(await found(h, "career%20chat")).toEqual([c]);
    expect(await found(h, "amir")).toEqual([t]);
    expect(await found(h, "keynote")).toEqual([wb]);
    expect(await found(h, "intro%20call")).toEqual([t]);
    expect(await found(h, "angela")).toEqual([]);
    expect((await recordings(h, "q=amir")).total).toBe(1);
    expect(await found(w.zed.userId, "angela", LEARNER)).toEqual(
      [c, wb].sort(),
    );
    expect(await found(w.amir.userId, "keynote", LEARNER)).toEqual([wb]);
    expect(sorted(await recordings(w.amir.userId, "", LEARNER))).toEqual(
      [wb, t].sort(),
    );
  });

  it("pages over every shown booking", async () => {
    const w = await world();
    for (let i = 0; i < 11; i++) {
      const b = await consultation(w, w.zed, `Run ${i}`);
      await recording(b.occurrenceId, `file ${i}`);
    }
    await consultation(w, w.zed, "Nothing kept");
    const first = await recordings(w.host.userId);
    const second = await recordings(w.host.userId, "page=2");
    expect([first.total, first.groups.length]).toEqual([11, 10]);
    expect([second.total, second.groups.length]).toEqual([11, 1]);
  });

  it("lists an extra session under its class, found by the class's title", async () => {
    const w = await world();
    const klass = await group(w, "CLASS", "Astro masterclass", [w.zed]);
    const extra = await extraSession(w, klass.appointmentId);
    await recording(extra.occurrenceId, "bonus hour");

    for (const [who, owner] of [
      [w.host.userId, EXPERT],
      [w.zed.userId, LEARNER],
    ] as const) {
      const page = await recordings(who, "q=astro", owner);
      expect(ids(page)).toEqual([extra.appointmentId]);
      expect(page.groups[0]!.session).toMatchObject({
        kind: "CLASS",
        title: "Astro masterclass",
        bookingId: klass.appointmentId,
      });
    }
    expect((await recordings(w.host.userId, "kind=CLASS")).total).toBe(1);
  });
});

describe("organisation libraries", () => {
  it("Mine holds the member's own bookings there; Everyone is counts only and ignores search", async () => {
    const w = await world();
    const org = await seedOrg();
    const other = await seedHost();
    const mine = await consultation(w, w.zed, "Org chat", { org: org.id });
    const theirs = await consultation(w, w.amir, "Peer chat", {
      org: org.id,
      host: other,
    });
    const own = await consultation(w, w.zed, "Private chat");
    for (const b of [mine, theirs, own]) {
      await document(b.appointmentId, "brief.pdf");
      await recording(b.occurrenceId, "take", { minutes: 40 });
    }
    await recording(mine.occurrenceId, "broken", { status: "FAILED" });
    const owner = (everyone: boolean): LibraryOwner => ({
      kind: "org",
      orgId: org.id,
      everyone,
    });

    for (const read of [documents, recordings]) {
      // The personal trees leave organisation bookings out.
      expect(ids(await read(w.host.userId))).toEqual([own.appointmentId]);
      expect(ids(await read(w.host.userId, "", owner(false)))).toEqual([
        mine.appointmentId,
      ]);
      expect(ids(await read(w.zed.userId, "", owner(false)))).toEqual([
        mine.appointmentId,
      ]);
      const everyone = await read(
        w.host.userId,
        `q=zzz-nothing&person=${w.zed.userId}&sort=person`,
        owner(true),
      );
      expect(sorted(everyone)).toEqual(
        [mine.appointmentId, theirs.appointmentId].sort(),
      );
      expect(everyone.total).toBe(2);
      for (const g of everyone.groups) {
        expect(g.files).toEqual([]);
        expect(g.session.counterpartName).toBeNull();
      }
      expect(JSON.stringify(everyone)).not.toMatch(/brief|"take"|broken/);
    }

    const docs = await documents(w.host.userId, "", owner(true));
    expect(docs.groups[0]!.summary).toEqual({
      documents: { threads: 1, open: 1, done: 0 },
    });
    const recs = await recordings(w.host.userId, "", owner(true));
    expect(recs.groups.map((g) => g.summary)).toEqual([
      { recordings: { count: 1, minutes: 40 } },
      { recordings: { count: 1, minutes: 40 } },
    ]);
  });
});
