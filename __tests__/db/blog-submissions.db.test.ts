/**
 * Blog submissions on real Postgres: the constraints and row-level security, the author's writes
 * (cap, ownership, versions, the sensitive flag), decisions that race, erasure and retention.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { BlogSubmissionFileKind, Prisma } from "@prisma/client";

import prisma from "../../lib/prisma";
import { seedHost, type SeededHost } from "./booking/harness";
import { seedUser } from "./seed";

const mockActor = vi.hoisted(() => ({ id: "", role: "STAFF" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({
    session: { user: { id: mockActor.id, role: mockActor.role } },
  }),
}));

// Only the rows are under test; no object exists to delete.
vi.mock("../../lib/supabase-storage-core", async () => ({
  ...(await vi.importActual<typeof import("../../lib/supabase-storage-core")>(
    "../../lib/supabase-storage-core",
  )),
  deleteAsset: async () => true,
}));

import { PATCH as decide } from "../../app/api/admin/blog-submissions/[submissionId]/route";
import { PATCH as publish } from "../../app/api/admin/blog-submissions/[submissionId]/publish/route";
import {
  BLOG_CONFIRMATIONS,
  type BlogSubmissionInput,
} from "../../lib/blog-submissions/contract";
import {
  readBlogSubmission,
  readBlogSubmissionQueue,
  readOwnBlogSubmissions,
} from "../../lib/blog-submissions/read";
import {
  createBlogSubmission,
  resubmitBlogSubmission,
  withdrawBlogSubmission,
} from "../../lib/blog-submissions/submit";
import { scrubProfileFilesTx } from "../../lib/compliance/erasure/profile-files";
import {
  declinedBlogSubmissionWhere,
  unlinkedBlogFileWhere,
} from "../../scripts/cleanup/sweep-verification";

const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEWER = randomUUID();

beforeEach(async () => {
  mockActor.id = (await seedUser("STAFF")).userId;
  mockActor.role = "STAFF";
});

const file = (host: SeededHost, kind: BlogSubmissionFileKind = "ARTICLE") =>
  prisma.blogSubmissionFile.create({
    data: {
      kind,
      originalName: kind === "ARTICLE" ? "draft.md" : "chart.png",
      mimeType: kind === "ARTICLE" ? "text/markdown" : "image/png",
      fileSize: 100,
      storagePath: `articles/${host.userId}/${randomUUID()}`,
      uploadedByUserId: host.userId,
    },
  });

const inputFor = (
  articleFileId: string,
  change: Partial<BlogSubmissionInput> = {},
): BlogSubmissionInput => ({
  title: "Database tier article",
  summary: "One sentence.",
  category: "business",
  subcategory: "saas-metrics",
  sources: null,
  authorBio: "Two lines.",
  containsAdvice: false,
  articleFileId,
  imageFileIds: [],
  confirmsOwnWork: true,
  confirmsMayPublish: true,
  confirmationVersion: BLOG_CONFIRMATIONS.version,
  ...change,
});

async function submit(
  host: SeededHost,
  change: Partial<BlogSubmissionInput> = {},
) {
  const article = await file(host);
  const { id } = await createBlogSubmission(
    host.userId,
    inputFor(article.id, change),
  );
  return id;
}

const rowOf = (id: string) =>
  prisma.blogSubmission.findUniqueOrThrow({ where: { id } });

async function send(door: typeof decide, id: string, body: object) {
  const res = await door(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ submissionId: id }) },
  );
  const answer: { code?: string } = await res.json();
  return { status: res.status, code: answer.code };
}
const askForChanges = (id: string, round: number) =>
  send(decide, id, {
    decision: "CHANGES_REQUESTED",
    round,
    feedback: "Add your sources.",
  });

it("has row-level security on, with no policy, on both tables", async () => {
  const tables = await prisma.$queryRaw<
    { relname: string; relrowsecurity: boolean; policies: bigint }[]
  >`SELECT c.relname, c.relrowsecurity,
           (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c WHERE c.relname IN ('BlogSubmission', 'BlogSubmissionFile') ORDER BY 1`;
  expect(tables).toEqual([
    { relname: "BlogSubmission", relrowsecurity: true, policies: BigInt(0) },
    {
      relname: "BlogSubmissionFile",
      relrowsecurity: true,
      policies: BigInt(0),
    },
  ]);
});

describe("the constraints", () => {
  const decided = { decidedAt: new Date(), decidedById: REVIEWER };
  const refused: [string, Prisma.BlogSubmissionUncheckedUpdateInput][] = [
    ["blog_submission_round_cap", { round: 5 }],
    [
      "blog_submission_round_cap",
      { status: "CHANGES_REQUESTED", round: 4, feedback: "x", ...decided },
    ],
    ["blog_submission_decision_recorded", { status: "APPROVED" }],
    ["blog_submission_decision_recorded", decided],
    [
      "blog_submission_refusal_explained",
      { status: "DECLINED", feedback: " ", ...decided },
    ],
    ["blog_submission_published_has_path", { status: "PUBLISHED", ...decided }],
    [
      "blog_submission_published_path_format",
      {
        status: "PUBLISHED",
        publishedPath: "/blog/Not A Slug",
        publishedAt: new Date(),
        ...decided,
      },
    ],
  ];
  it.each(refused)("%s refuses %o", async (constraint, data) => {
    const id = await submit(await seedHost());
    await expect(
      prisma.blogSubmission.update({ where: { id }, data }),
    ).rejects.toThrow(constraint);
  });

  it.each<[string, Prisma.BlogSubmissionFileUncheckedUpdateInput]>([
    ["blog_submission_file_linked_with_round", { round: 1 }],
    ["blog_submission_file_size", { fileSize: 10 * 1024 * 1024 + 1 }],
    ["blog_submission_file_type_matches_kind", { mimeType: "text/html" }],
    ["blog_submission_file_type_matches_kind", { kind: "IMAGE" }],
  ])("%s refuses %o", async (constraint, data) => {
    const { id } = await file(await seedHost());
    await expect(
      prisma.blogSubmissionFile.update({ where: { id }, data }),
    ).rejects.toThrow(constraint);
  });

  it("allows one article file per version", async () => {
    const host = await seedHost();
    const submissionId = await submit(host);
    const second = await file(host);
    await expect(
      prisma.blogSubmissionFile.update({
        where: { id: second.id },
        data: { submissionId, round: 1 },
      }),
    ).rejects.toThrow();
  });
});

describe("the author", () => {
  it("holds three open submissions at most, even when two are sent at once", async () => {
    const host = await seedHost();
    await submit(host);
    await submit(host);
    const outcomes = await Promise.allSettled([submit(host), submit(host)]);

    expect(outcomes.map((o) => o.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
      reason: { code: "OPEN_LIMIT" },
    });
    expect((await readOwnBlogSubmissions(host.userId)).canSubmit).toBe(false);
  });

  it("must be approved", async () => {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { verificationStatus: "UNDER_REVIEW" },
    });
    await expect(submit(host)).rejects.toMatchObject({
      code: "NOT_APPROVED_EXPERT",
    });
  });

  it("submits a file once, and never somebody else's", async () => {
    const host = await seedHost();
    const other = await seedHost();
    const article = await file(host);
    await createBlogSubmission(host.userId, inputFor(article.id));

    for (const userId of [host.userId, other.userId]) {
      await expect(
        createBlogSubmission(userId, inputFor(article.id)),
      ).rejects.toMatchObject({ code: "FILES_UNAVAILABLE" });
    }
    const strangersImage = await file(other, "IMAGE");
    await expect(
      submit(host, { imageFileIds: [strangersImage.id] }),
    ).rejects.toMatchObject({ code: "FILES_UNAVAILABLE" });
    // The refused writes left nothing behind.
    expect(
      await prisma.blogSubmission.count({
        where: {
          expertProfileId: {
            in: [host.expertProfileId, other.expertProfileId],
          },
        },
      }),
    ).toBe(1);
  });

  it("sends a new version only when asked, keeping an image, and the older article stays with its version", async () => {
    const host = await seedHost();
    const image = await file(host, "IMAGE");
    const id = await submit(host, { imageFileIds: [image.id] });
    const next = async () =>
      inputFor((await file(host)).id, {
        title: "Second title",
        imageFileIds: [image.id],
      });
    await expect(
      resubmitBlogSubmission(host.userId, id, await next()),
    ).rejects.toMatchObject({ code: "NOT_AWAITING_CHANGES" });

    expect((await askForChanges(id, 1)).status).toBe(200);
    const stranger = await seedHost();
    await expect(
      resubmitBlogSubmission(stranger.userId, id, await next()),
    ).rejects.toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });

    const input = await next();
    expect(await resubmitBlogSubmission(host.userId, id, input)).toMatchObject({
      round: 2,
    });
    await expect(
      resubmitBlogSubmission(host.userId, id, input),
    ).rejects.toMatchObject({ code: "NOT_AWAITING_CHANGES" });

    const seen = await readBlogSubmission(id, "STAFF");
    expect(seen).toMatchObject({
      status: "SUBMITTED",
      title: "Second title",
      round: 2,
      feedback: "Add your sources.",
      decidedAt: null,
      viewerIsAdmin: false,
      author: { expertProfileId: host.expertProfileId, userId: host.userId },
    });
    expect(seen?.files.map((f) => `${f.kind} ${f.round}`).sort()).toEqual([
      "ARTICLE 1",
      "ARTICLE 2",
      "IMAGE 2",
    ]);
    const own = (await readOwnBlogSubmissions(host.userId)).submissions[0];
    expect(own).not.toHaveProperty("internalNote");
    expect(own).not.toHaveProperty("isSensitive");
  });

  it("answers three change requests and no fourth", async () => {
    const host = await seedHost();
    const id = await submit(host);
    for (const round of [1, 2, 3]) {
      expect((await askForChanges(id, round)).status).toBe(200);
      await resubmitBlogSubmission(
        host.userId,
        id,
        inputFor((await file(host)).id),
      );
    }
    expect(await askForChanges(id, 4)).toEqual({
      status: 409,
      code: "ROUND_CAP",
    });
  });

  it("raises the flag with finance or declared advice, and a new version never lowers it", async () => {
    const host = await seedHost();
    const finance = await submit(host, {
      category: "finance",
      subcategory: "choosing-an-expert",
    });
    const advice = await submit(host, { containsAdvice: true });
    const plain = await submit(host);
    expect((await rowOf(finance)).isSensitive).toBe(true);
    expect((await rowOf(plain)).isSensitive).toBe(false);

    await askForChanges(advice, 1);
    await resubmitBlogSubmission(
      host.userId,
      advice,
      inputFor((await file(host)).id),
    );
    expect((await rowOf(advice)).isSensitive).toBe(true);
  });
});

describe("a decision", () => {
  it("is taken once when two reviewers act together, with one audit row", async () => {
    const id = await submit(await seedHost());
    const answers = await Promise.all([
      send(decide, id, { decision: "APPROVED", round: 1 }),
      send(decide, id, {
        decision: "DECLINED",
        round: 1,
        feedback: "Off topic.",
      }),
    ]);

    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(await prisma.opsActionLog.count({ where: { targetId: id } })).toBe(
      1,
    );
  });

  it("on a sensitive article is refused to staff inside the update, and open to an admin", async () => {
    const id = await submit(await seedHost(), { containsAdvice: true });
    const approve = () => send(decide, id, { decision: "APPROVED", round: 1 });

    expect(await approve()).toEqual({ status: 403, code: "ADMIN_ONLY" });
    expect((await rowOf(id)).status).toBe("SUBMITTED");
    mockActor.role = "ADMIN";
    expect((await approve()).status).toBe(200);
  });

  it("ends published at an address no other submission holds", async () => {
    const host = await seedHost();
    const publishedPath = `/blog/tier-${randomUUID()}`;
    const [first, second] = [await submit(host), await submit(host)];
    for (const id of [first, second]) {
      await send(decide, id, { decision: "APPROVED", round: 1 });
    }

    expect((await send(publish, first, { publishedPath })).status).toBe(200);
    expect(await send(publish, second, { publishedPath })).toEqual({
      status: 409,
      code: "PATH_TAKEN",
    });
    expect((await rowOf(second)).status).toBe("APPROVED");
  });
});

it("stages the author's bell and email with the decision, once, and nothing for a submission", async () => {
  const host = await seedHost();
  const id = await submit(host);
  const staged = async () => ({
    bells: await prisma.notificationOutbox.count({
      where: { entityRef: `blog-submission:${id}` },
    }),
    emails: await prisma.emailOutbox.count({
      where: {
        emailType: "BLOG_SUBMISSION_STATUS",
        entityRef: `blog-submission:${id}`,
      },
    }),
  });
  expect(await staged()).toEqual({ bells: 0, emails: 0 });
  await askForChanges(id, 1);
  expect(await staged()).toEqual({ bells: 1, emails: 1 });
});

it("withdraws an open article with its file rows, and keeps a decided one", async () => {
  const host = await seedHost();
  const open = await submit(host);
  const decided = await submit(host);
  await askForChanges(decided, 1);
  await prisma.blogSubmission.update({
    where: { id: decided },
    data: {
      status: "DECLINED",
      decidedAt: new Date(),
      decidedById: REVIEWER,
    },
  });
  const rows = (submissionId: string) =>
    prisma.blogSubmissionFile.count({ where: { submissionId } });

  await expect(
    withdrawBlogSubmission((await seedHost()).userId, open),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    withdrawBlogSubmission(host.userId, decided),
  ).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
  await withdrawBlogSubmission(host.userId, open);

  expect(await prisma.blogSubmission.count({ where: { id: open } })).toBe(0);
  expect([await rows(open), await rows(decided)]).toEqual([0, 1]);
});

it("lists the queue longest waiting first, with its author", async () => {
  const host = await seedHost();
  const [later, first] = [await submit(host), await submit(host)];
  for (const [id, submittedAt] of [
    [later, "2020-01-02T00:00:00Z"],
    [first, "2020-01-01T00:00:00Z"],
  ]) {
    await prisma.blogSubmission.update({
      where: { id },
      data: { submittedAt: new Date(submittedAt) },
    });
  }
  const { submissions } = await readBlogSubmissionQueue(undefined, {
    page: 1,
    limit: 100,
    skip: 0,
  });
  expect(
    submissions.filter((row) => row.author.userId === host.userId),
  ).toMatchObject([
    { id: first, author: { name: "Database tier consultant" } },
    { id: later },
  ]);
});

it("erases every submission and file row of the author, collects the paths, and leaves other experts' alone", async () => {
  const host = await seedHost();
  const other = await seedHost();
  await submit(host);
  const pending = await file(host);
  const kept = await submit(other);
  const paths = await prisma.blogSubmissionFile.findMany({
    where: { uploadedByUserId: host.userId },
    select: { storagePath: true },
  });

  const collected = await prisma.$transaction((tx) =>
    scrubProfileFilesTx(tx, host.userId, {
      image: null,
      profileDisplayImage: null,
    }),
  );

  expect(collected["blog-submissions"].sort()).toEqual(
    paths.map((p) => p.storagePath).sort(),
  );
  expect(collected["blog-submissions"]).toContain(pending.storagePath);
  expect(
    await prisma.blogSubmission.count({
      where: { expertProfileId: host.expertProfileId },
    }),
  ).toBe(0);
  expect(
    await prisma.blogSubmissionFile.count({
      where: { uploadedByUserId: host.userId },
    }),
  ).toBe(0);
  expect((await rowOf(kept)).status).toBe("SUBMITTED");
});

it("lets go of a declined submission after 180 days and of an unsubmitted file after 7", async () => {
  const host = await seedHost();
  const ago = (days: number) => new Date(Date.now() - days * DAY_MS);
  const decidedAgo = async (status: "DECLINED" | "APPROVED", days: number) => {
    const id = await submit(await seedHost());
    await prisma.blogSubmission.update({
      where: { id },
      data: {
        status,
        feedback: "No.",
        decidedAt: ago(days),
        decidedById: REVIEWER,
      },
    });
    return id;
  };
  const due = await decidedAgo("DECLINED", 181);
  const ids = [
    due,
    await decidedAgo("DECLINED", 179),
    await decidedAgo("APPROVED", 400),
  ];
  const now = new Date();
  expect(
    await prisma.blogSubmission.findMany({
      where: { AND: [declinedBlogSubmissionWhere(now), { id: { in: ids } }] },
      select: { id: true },
    }),
  ).toEqual([{ id: due }]);

  const [stale, fresh] = [await file(host), await file(host)];
  await prisma.blogSubmissionFile.update({
    where: { id: stale.id },
    data: { uploadedAt: ago(8) },
  });
  expect(
    await prisma.blogSubmissionFile.findMany({
      where: {
        AND: [unlinkedBlogFileWhere(now), { id: { in: [stale.id, fresh.id] } }],
      },
      select: { id: true },
    }),
  ).toEqual([{ id: stale.id }]);
});
