/** The expert form's checks and prefill, and when the page shows an explanation instead of the form. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BlogWorkspace } from "@/components/dashboard/blog/BlogWorkspace";
import type {
  ExpertBlogSubmission,
  ExpertBlogSubmissionsResponse,
} from "@/lib/blog-submissions/contract";
import { blogFileRefusal } from "@/lib/blog-submissions/upload-client";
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

describe("a refused file", () => {
  it("says why, from a file route's code or the limiter's sentence", () => {
    expect(
      blogFileRefusal({ code: "STORAGE_UNAVAILABLE", message: "x" }, "failed"),
    ).toMatch("File storage is unavailable");
    expect(blogFileRefusal({ error: "Too many requests." }, "failed")).toBe(
      "Too many requests.",
    );
    expect(blogFileRefusal({ code: "SERVER_ERROR" }, "failed")).toBe("failed");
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
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const openForm = async () =>
    fireEvent.click(
      await screen.findByRole("button", { name: "New article" }),
    );

  const show = (
    data: Partial<ExpertBlogSubmissionsResponse>,
    props: { startOpen?: boolean } = {},
  ) => {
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
        <BlogWorkspace {...props} />
      </QueryClientProvider>,
    );
  };

  it("lists past articles first; the form opens from New article and Close returns to it", async () => {
    show({ submissions: [submission] });
    const opener = await screen.findByRole("button", { name: "New article" });
    expect(screen.queryByRole("button", { name: "Submit article" })).toBeNull();
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "New article" }),
    );
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Half written" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(opener);
    expect(screen.queryByRole("button", { name: "Submit article" })).toBeNull();
    fireEvent.click(opener);
    expect(screen.getByLabelText("Title")).toHaveProperty(
      "value",
      "Half written",
    );
  });

  it("opens with the form when a link asks for a new article", async () => {
    show({}, { startOpen: true });
    expect(
      await screen.findByRole("button", { name: "Submit article" }),
    ).toBeTruthy();
  });

  it("shows the form with both confirmations unticked", async () => {
    show({});
    await openForm();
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
      expect(
        screen.queryByRole("button", { name: "New article" }),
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

  it("moves focus to the first problem of a refused form", async () => {
    show({});
    await openForm();
    fireEvent.click(
      await screen.findByRole("button", { name: "Submit article" }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Title")),
    );
  });

  it("moves to the form when a new version is started", async () => {
    show({ submissions: [submission] });
    fireEvent.click(
      await screen.findByRole("button", { name: "Send a new version" }),
    );
    const form = screen.getByRole("region", {
      name: 'New version of "A title"',
    });
    expect(document.activeElement).toBe(form);
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "A title");
  });

  it("keeps focus on the page after a withdrawal", async () => {
    let submissions = [submission];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") submissions = [];
      return Response.json({
        submissions,
        pendingFiles: [],
        canSubmit: true,
        isApprovedExpert: true,
      });
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BlogWorkspace />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw" }));
    await screen.findByText("Nothing submitted yet");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("region", { name: "Write for the blog" }),
      ),
    );
  });
});
