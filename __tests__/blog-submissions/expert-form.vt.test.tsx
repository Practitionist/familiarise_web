/** The expert form's checks and prefill, and when the page shows an explanation instead of the form. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BlogWorkspace } from "@/components/dashboard/blog/BlogWorkspace";
import type {
  ExpertBlogSubmission,
  ExpertBlogSubmissionsResponse,
} from "@/lib/blog-submissions/contract";
import {
  EMPTY_DRAFT,
  draftFrom,
  fileProblem,
  parseDraft,
} from "@/lib/blog-submissions/form";

const fileId = (n: number) => `0190a000-0000-7000-8000-00000000000${n}`;

const filled = {
  ...EMPTY_DRAFT,
  title: "A title",
  summary: "One sentence.",
  category: "business",
  subcategory: "saas-metrics",
  authorBio: "Two lines.",
  articleFileId: fileId(1),
  confirmsOwnWork: true,
  confirmsMayPublish: true,
};

const submission: ExpertBlogSubmission = {
  id: fileId(9),
  status: "CHANGES_REQUESTED",
  title: "A title",
  summary: "One sentence.",
  category: "business",
  subcategory: "saas-metrics",
  sources: null,
  authorBio: "Two lines.",
  round: 2,
  submittedAt: "2026-12-01T00:00:00.000Z",
  decidedAt: null,
  feedback: "Add your sources.",
  publishedPath: null,
  publishedAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  files: [
    { n: 1, kind: "ARTICLE", round: 2 },
    { n: 2, kind: "IMAGE", round: 2 },
    { n: 3, kind: "IMAGE", round: 1 },
  ].map(({ n, kind, round }) => ({
    id: fileId(n),
    kind: kind as "ARTICLE" | "IMAGE",
    originalName: `file-${n}`,
    mimeType: "text/markdown",
    fileSize: 10,
    round,
    downloadUrl: `/download/${n}`,
  })),
};

describe("the form's checks", () => {
  it("takes a filled draft and names every missing field of an empty one", () => {
    expect(parseDraft(filled)).toMatchObject({ ok: true });
    const empty = parseDraft(EMPTY_DRAFT);
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(Object.keys(empty.errors).sort()).toEqual([
      "articleFileId",
      "authorBio",
      "category",
      "confirmsMayPublish",
      "confirmsOwnWork",
      "subcategory",
      "summary",
      "title",
    ]);
  });

  it("refuses a topic of another category", () => {
    const result = parseDraft({ ...filled, subcategory: "ai-agents" });
    expect(result).toMatchObject({
      ok: false,
      errors: { subcategory: "Choose a topic from this category." },
    });
  });

  it("starts a new version from the last one, with no article and unticked boxes", () => {
    expect(draftFrom(submission)).toEqual({
      ...EMPTY_DRAFT,
      title: "A title",
      summary: "One sentence.",
      category: "business",
      subcategory: "saas-metrics",
      authorBio: "Two lines.",
      imageFileIds: [fileId(2)],
    });
  });

  it("explains a wrong or oversized file before any request", () => {
    expect(fileProblem("ARTICLE", { name: "a.pdf", size: 10 })).toMatch(
      ".docx or .md",
    );
    expect(
      fileProblem("IMAGE", { name: "a.png", size: 6 * 1024 * 1024 }),
    ).toMatch("5 MB");
    expect(fileProblem("ARTICLE", { name: "a.md", size: 10 })).toBeNull();
  });
});

describe("the page", () => {
  // jsdom has neither; the checkboxes and the confirm dialog ask for them.
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (data: Partial<ExpertBlogSubmissionsResponse>) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        submissions: [],
        pendingFiles: [],
        canSubmit: true,
        isApprovedExpert: true,
        ...data,
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BlogWorkspace />
      </QueryClientProvider>,
    );
  };

  it("shows the form with both confirmations unticked", async () => {
    show({});
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "false",
    ]);
    expect(
      screen.getByLabelText("I wrote this and may publish it"),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("Familiarise may edit and publish it"),
    ).toBeTruthy();
  });

  it.each([
    [false, "once your expert profile is approved"],
    [true, "You have 3 articles open already"],
  ])(
    "explains instead of showing the form (approved: %s)",
    async (isApprovedExpert, why) => {
      show({ canSubmit: false, isApprovedExpert });
      expect(await screen.findByText(why, { exact: false })).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Submit article" }),
      ).toBeNull();
    },
  );

  it("offers a new version and withdrawal when changes are requested", async () => {
    show({ submissions: [submission] });
    expect(
      await screen.findByRole("button", { name: "Send a new version" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });
});
