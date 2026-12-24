/** @vitest-environment node */
/** What the author is told for each status: who, which link, and staff's words as plain text. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BlogSubmissionStatus } from "@prisma/client";
import { render } from "react-email";

import BlogSubmissionStatusEmail from "@/emails/blog/BlogSubmissionStatusEmail";
import { stageBlogStatusNotice } from "@/lib/blog-submissions/status-notice";
import { templateFor } from "@/lib/novu/templates";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import type { Tx } from "@/lib/prisma";

const bell = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ id: "b" })));
const email = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => []));
vi.mock("@/lib/novu/stage-bell", () => ({ stageBell: bell }));
vi.mock("@/lib/email/senders/people", () => ({
  stageBlogSubmissionStatusEmail: email,
}));
vi.mock("@/lib/email/send-to-recipients", () => ({ attemptStaged: vi.fn() }));
vi.mock("@/lib/novu/outbox", () => ({ attemptTrigger: vi.fn() }));

const change = (status: BlogSubmissionStatus) => ({
  submissionId: "s1",
  status,
  title: "A title",
  round: 2,
  authorUserId: "u1",
  authorProfileId: "p1",
  feedback: "Add your sources.",
  publishedPath: status === "PUBLISHED" ? "/blog/a-title" : null,
});

beforeEach(() => vi.clearAllMocks());

it("tells the author nothing about their own submission", async () => {
  await stageBlogStatusNotice({} as Tx, change("SUBMITTED"));
  expect(bell).not.toHaveBeenCalled();
  expect(email).not.toHaveBeenCalled();
});

const PAGE = "/dashboard/consultant/p1/blog";

describe.each([
  ["CHANGES_REQUESTED", PAGE, "Add your sources."],
  ["APPROVED", PAGE, "Add your sources."],
  ["DECLINED", PAGE, "Add your sources."],
  ["PUBLISHED", "/blog/a-title", undefined],
] as const)("%s", (status, url, message) => {
  it("stages one bell and one email to the author", async () => {
    await stageBlogStatusNotice({} as Tx, change(status));
    expect(bell.mock.calls[0][1]).toMatchObject({
      workflowId: NOVU_WORKFLOWS.BLOG_SUBMISSION_STATUS,
      recipients: ["u1"],
      dedupeKey: `blog-submission:s1:${status}:2`,
      payload: { status, title: "A title", dashboardUrl: url },
    });
    expect(
      (bell.mock.calls[0][1] as { payload: { message?: string } }).payload
        .message,
    ).toBe(message);
    expect(email.mock.calls[0][1]).toMatchObject({
      authorUserId: "u1",
      status,
      url,
    });
  });
});

it("has a bell sentence for every status that rings", () => {
  const body = templateFor(NOVU_WORKFLOWS.BLOG_SUBMISSION_STATUS)?.inApp.body;
  for (const part of [
    "'CHANGES_REQUESTED' %}Changes were requested",
    "'APPROVED' %}Your article {{payload.title}} was approved",
    "'DECLINED' %}Your article {{payload.title}} was declined",
    "{% else %}Your article {{payload.title}} is live",
  ]) {
    expect(body).toContain(part);
  }
});

it("escapes feedback in the email and leaves it off a published article", async () => {
  const html = (status: "DECLINED" | "PUBLISHED") =>
    render(
      <BlogSubmissionStatusEmail
        status={status}
        title="A title"
        feedback={'<a href="https://x.test">here</a>'}
        url="https://familiarise.test/x"
      />,
    );
  const declined = await html("DECLINED");
  expect(declined).toContain("&lt;a href=");
  expect(declined).not.toContain('<a href="https://x.test"');
  expect(await html("PUBLISHED")).not.toContain("x.test");
});
