/**
 * An expert application's own page: the documents beside the claimed details
 * and one decision. There is one message field and three decisions; a decision
 * goes straight on to the next pending application of the list the reviewer
 * came from, and the page asks nothing of any other site.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
const mockRefresh = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/verification/x",
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  useSearchParams: () => new URLSearchParams(mockSearch),
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockGetVerificationItem = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api/operators", () => ({
  getVerificationItem: (...args: unknown[]) => mockGetVerificationItem(...args),
}));
const mockRequirePage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-guard", () => ({
  requireBackofficePage: (...args: unknown[]) => mockRequirePage(...args),
}));

import BackofficeVerificationApplicationPage from "../../app/dashboard/(backoffice)/[tree]/verification/[verificationId]/page";
import { VerificationDecision } from "../../components/dashboard/backoffice/verification/VerificationDecision";
import {
  CHECKLIST,
  MESSAGE_MAX,
  auditReason,
} from "../../components/dashboard/backoffice/verification/verification-decision";
import { VERIFICATION_DOCUMENT_ISSUE_LABEL } from "../../lib/labels/verification-labels";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";
import type { VerificationItem } from "../../lib/backoffice/people-list-schemas";
import { ReviewVerificationSchema } from "../../schemas/verifications";
import {
  APPLICATION_ID,
  NEXT_APPLICATION_ID,
  application,
  applicationsPage,
  ok,
  pdf,
  refused,
} from "../fixtures/verification-applications";

// jsdom lacks these; the Radix checkbox and select only need them to exist.
window.HTMLElement.prototype.hasPointerCapture = () => false;
window.HTMLElement.prototype.scrollIntoView = () => {};
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const reviewBody = ReviewVerificationSchema.extend({ reason: opsReasonSchema });

const originalFetch = global.fetch;
const mockFetch = vi.fn();

/** Every write the page made: its method, path and parsed body. */
const writes = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method)
    .map(([url, init]) => ({
      method: init.method as string,
      url: String(url),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    }));

function renderApplication({
  item = application(),
  list = [application()],
  search = "",
  answer = ok({ message: "ok" }),
}: {
  item?: VerificationItem;
  list?: VerificationItem[];
  search?: string;
  /** The review route's answer. */
  answer?: Response;
} = {}) {
  mockSearch = search;
  mockFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method ? answer : ok(applicationsPage(list)),
  );
  global.fetch = mockFetch as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <VerificationDecision application={item} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockFetch.mockReset();
  mockPush.mockClear();
  mockRefresh.mockClear();
  mockToast.mockClear();
});
afterEach(() => {
  global.fetch = originalFetch;
});

const button = (name: string) => screen.getByRole("button", { name });
const choose = (name: string) =>
  fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${name}`) }));
/** The chosen decision's message field; choose a decision first. */
const messageField = () =>
  screen.getByRole("textbox", {
    name: /^(What Aarav will read|Note for the activity log)/,
  });
const write = (text: string) =>
  fireEvent.change(messageField(), { target: { value: text } });
const tickAll = () => {
  for (const item of CHECKLIST) {
    fireEvent.click(screen.getByRole("checkbox", { name: item.label }));
  }
};
const markDocument = (
  issue: keyof typeof VERIFICATION_DOCUMENT_ISSUE_LABEL,
) => {
  fireEvent.click(button("Has a problem"));
  fireEvent.keyDown(screen.getByRole("combobox", { name: /^What is wrong/ }), {
    key: "Enter",
  });
  fireEvent.click(
    screen.getByRole("option", {
      name: VERIFICATION_DOCUMENT_ISSUE_LABEL[issue],
    }),
  );
};
/** Waits until the list the page came from has loaded, so "next" is known. */
const listLoaded = () =>
  waitFor(() =>
    expect(
      mockFetch.mock.calls.some(([url]) =>
        String(url).startsWith("/api/admin/verification?"),
      ),
    ).toBe(true),
  );

const ALL_CHECKS =
  "Approved. Checked: the name matches the profile; the credential is readable and current; the documents support the claimed experience.";

describe("an application's page", () => {
  it("shows the documents, what they say and three decisions, none chosen", () => {
    renderApplication({
      item: application({
        expert: { linkedinUrl: "https://www.linkedin.com/in/aarav" },
      }),
    });
    expect(
      screen.getByRole("heading", { name: "Aarav Anderson" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual([
      expect.stringMatching(/^Approve/),
      expect.stringMatching(/^Ask for more/),
      expect.stringMatching(/^Turn down/),
    ]);
    expect(button("Choose a decision")).toBeDisabled();
    expect(screen.getByText("What Aarav says")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "LinkedIn profile" }),
    ).toHaveAttribute("href", "https://www.linkedin.com/in/aarav");
    expect(
      screen.getByRole("link", { name: "Degree certificate" }),
    ).toHaveAttribute(
      "href",
      "/api/verification/documents/doc-degree/download?disposition=inline",
    );
  });

  it("never says Expert, and its breadcrumb links back to Verification with the list's filters", () => {
    renderApplication({ search: "status=NEEDS_INFO&q=aarav&page=2" });
    const crumbs = within(
      screen.getByRole("navigation", { name: "Breadcrumb" }),
    );
    expect(crumbs.getByRole("link", { name: "Verification" })).toHaveAttribute(
      "href",
      "/dashboard/admin/verification?q=aarav&status=NEEDS_INFO&page=2",
    );
    expect(crumbs.getByText("Aarav Anderson")).toHaveAttribute(
      "aria-current",
      "page",
    );
    // The breadcrumb is the one way back: no second link to the list.
    expect(screen.queryByRole("link", { name: "Experts" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/consultant/i);
  });

  it("lists every document, each opening in a new tab through the download route", () => {
    renderApplication({
      item: application({
        documents: [pdf("doc-a", "Degree"), pdf("doc-b", "Licence")],
      }),
    });
    for (const [name, id] of [
      ["Degree", "doc-a"],
      ["Licence", "doc-b"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute(
        "href",
        `/api/verification/documents/${id}/download?disposition=inline`,
      );
      expect(link).toHaveAttribute("target", "_blank");
    }
  });

  it.each([
    "javascript:alert(document.cookie)",
    "https://www.linkedin.com.evil.test/in/aarav",
    "https://www.linkedin.com:pw@evil.test/in/aarav",
    "https://www.linkedin.com/company/acme",
    "data:text/html,<script>1</script>",
  ])("shows a stored LinkedIn value of %s as text, not as a link", (stored) => {
    renderApplication({
      item: application({ expert: { linkedinUrl: stored } }),
    });
    expect(screen.queryByRole("link", { name: "LinkedIn profile" })).toBeNull();
    const shown = screen.getByText(stored);
    expect(shown.closest("a")).toBeNull();
    for (const link of screen.getAllByRole("link")) {
      expect(link.getAttribute("href")).not.toBe(stored);
    }
  });

  it("links a stored profile in any accepted form to its canonical https address", () => {
    renderApplication({
      item: application({
        expert: { linkedinUrl: "http://in.linkedin.com/in/aarav/?trk=x" },
      }),
    });
    expect(
      screen.getByRole("link", { name: "LinkedIn profile" }),
    ).toHaveAttribute("href", "https://www.linkedin.com/in/aarav");
  });

  it("asks nothing of any other site, even for an applicant with a remote photo", async () => {
    renderApplication({
      item: application({
        expert: {
          image: "https://lh3.googleusercontent.com/a/photo",
          linkedinUrl: "https://www.linkedin.com/in/aarav",
        },
      }),
    });
    await listLoaded();
    const loaded = Array.from(
      document.querySelectorAll(
        "img, iframe, embed, object, script, source, video, audio, link",
      ),
    ).map(
      (el) =>
        el.getAttribute("src") ??
        el.getAttribute("data") ??
        el.getAttribute("href") ??
        "",
    );
    for (const url of loaded) expect(url).toMatch(/^\/(?!\/)/);
    for (const [url] of mockFetch.mock.calls) {
      expect(String(url)).toMatch(/^\/(?!\/)/);
    }
    for (const file of [
      "VerificationDecision.tsx",
      "ApplicationDetails.tsx",
      "ApplicationDocuments.tsx",
      "VerificationDecisionForm.tsx",
    ]) {
      expect(
        read(`components/dashboard/backoffice/verification/${file}`),
      ).not.toMatch(/https?:\/\//);
    }
  });
});

describe("the decision", () => {
  it("refuses Turn down and Ask for more with an empty or too-short message", () => {
    renderApplication();
    for (const decision of ["Turn down", "Ask for more"]) {
      choose(decision);
      write("");
      expect(button(decision)).toBeDisabled();
      write("no");
      expect(button(decision)).toBeDisabled();
      fireEvent.click(button(decision));
      expect(writes()).toEqual([]);
      write("The licence has expired.");
      expect(button(decision)).toBeEnabled();
    }
  });

  it("sends a rejection's one message as the audit reason and as what the applicant reads", async () => {
    renderApplication();
    choose("Turn down");
    write("  The licence has expired.  ");
    fireEvent.click(button("Turn down"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [sent] = writes();
    expect(sent.method).toBe("PATCH");
    expect(sent.url).toBe(`/api/admin/verification/${APPLICATION_ID}`);
    expect(reviewBody.parse(sent.body)).toEqual({
      status: "REJECTED",
      reason: "The licence has expired.",
      rejectionReason: "The licence has expired.",
    });
    expect(sent.body).not.toHaveProperty("feedbackDetails");
    expect(sent.body).not.toHaveProperty("reviewNotes");
  });

  it("keeps Approve off with a blank message and an unticked checklist", () => {
    renderApplication();
    choose("Approve");
    expect(button("Approve")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: CHECKLIST[0].label }));
    expect(button("Approve")).toBeDisabled();
    fireEvent.click(button("Approve"));
    expect(writes()).toEqual([]);
  });

  it("approves on a full checklist alone, with the audit reason built from the checks and nothing for the applicant", async () => {
    renderApplication();
    choose("Approve");
    tickAll();
    expect(button("Approve")).toBeEnabled();
    fireEvent.click(button("Approve"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(reviewBody.parse(writes()[0].body)).toEqual({
      status: "APPROVED",
      reason: ALL_CHECKS,
    });
  });

  it("approves on a message alone, appending the ticked checks to the audit reason only", async () => {
    renderApplication();
    choose("Approve");
    write("Verified against the university register.");
    fireEvent.click(screen.getByRole("checkbox", { name: CHECKLIST[1].label }));
    fireEvent.click(button("Approve"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(reviewBody.parse(writes()[0].body)).toEqual({
      status: "APPROVED",
      reason:
        "Verified against the university register. Checked: the credential is readable and current.",
    });
  });

  it("keeps the longest message and every check inside the audit reason's limit", () => {
    const reason = auditReason("REJECTED", {
      message: "x".repeat(MESSAGE_MAX),
      ticked: new Set(CHECKLIST.map((item) => item.id)),
      verdicts: {},
      documentCount: 1,
    });
    expect(reason.length).toBeGreaterThan(MESSAGE_MAX);
    expect(opsReasonSchema.safeParse(reason).success).toBe(true);
  });

  it("sends a marked document with its reason code and no note", async () => {
    renderApplication();
    markDocument("EXPIRED");
    choose("Ask for more");
    write("The licence has expired. Upload the current one.");
    fireEvent.click(button("Ask for more"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const parsed = reviewBody.parse(writes()[0].body);
    expect(parsed).toMatchObject({
      status: "NEEDS_INFO",
      rejectionReason: "The licence has expired. Upload the current one.",
    });
    // No note is sent, so the review writes the document's note as null.
    expect(parsed.documentFeedback).toEqual([
      { documentId: "doc-degree", isValid: false, issue: "EXPIRED" },
    ]);
  });

  it("requires the message once a document is marked Other, even on a full checklist", () => {
    renderApplication();
    choose("Approve");
    tickAll();
    expect(button("Approve")).toBeEnabled();
    markDocument("OTHER");
    expect(button("Approve")).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(
      "A document is marked Other: name it here",
    );
    write("The degree certificate is a photo of a screen.");
    expect(button("Approve")).toBeEnabled();
  });

  it("cannot approve an application with no documents", () => {
    renderApplication({ item: application({ documents: [] }) });
    choose("Approve");
    tickAll();
    write("Looks fine to me.");
    expect(button("Approve")).toBeDisabled();
    expect(screen.getByText(/No documents are attached/)).toBeInTheDocument();
  });

  it("offers Approve and Turn down, not Ask for more, while waiting on the applicant", () => {
    renderApplication({
      item: application({
        status: "NEEDS_INFO",
        rejectionReason: "Upload the current licence.",
      }),
    });
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.queryByRole("radio", { name: /^Ask for more/ })).toBeNull();
  });

  it("shows a decided application with no form", () => {
    renderApplication({
      item: application({
        status: "REJECTED",
        rejectionReason: "The licence has expired.",
        reviewedAt: "2026-11-18T09:00:00.000Z",
      }),
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(
      screen.getByText("Message sent: The licence has expired."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Has a problem" })).toBeNull();
  });
});

describe("after a decision", () => {
  const next = application({
    id: NEXT_APPLICATION_ID,
    expert: { name: "Diya Shah" },
  });

  it("Approve opens the next pending application of the list the reviewer came from", async () => {
    renderApplication({
      list: [
        application(),
        application({ id: "decided", status: "APPROVED" }),
        next,
      ],
      search: "q=a",
    });
    await screen.findByText(
      "The next pending application opens after your decision.",
    );
    choose("Approve");
    tickAll();
    fireEvent.click(button("Approve"));
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(
        `/dashboard/admin/verification/${NEXT_APPLICATION_ID}?q=a`,
      ),
    );
    expect(mockToast).toHaveBeenCalledWith({ title: "Application approved" });
  });

  it("Reject and Ask for more move on the same way", async () => {
    renderApplication({ list: [application(), next] });
    await screen.findByText(
      "The next pending application opens after your decision.",
    );
    choose("Ask for more");
    write("The licence has expired.");
    fireEvent.click(button("Ask for more"));
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(
        `/dashboard/admin/verification/${NEXT_APPLICATION_ID}`,
      ),
    );
    expect(mockToast).toHaveBeenCalledWith({
      title: "More information requested",
    });
  });

  it("goes back to the tab when no other application is pending", async () => {
    renderApplication({ search: "page=2" });
    await listLoaded();
    expect(
      screen.getByText("You go back to the list after your decision."),
    ).toBeInTheDocument();
    choose("Approve");
    tickAll();
    fireEvent.click(button("Approve"));
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(
        "/dashboard/admin/verification?page=2",
      ),
    );
  });

  it("stays on the application and says why when the route refuses", async () => {
    renderApplication({
      answer: refused(
        409,
        "This request is approved and cannot be decided again",
      ),
    });
    choose("Approve");
    tickAll();
    fireEvent.click(button("Approve"));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "The decision was not saved",
        description: "This request is approved and cannot be decided again",
        variant: "destructive",
      }),
    );
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockRefresh).toHaveBeenCalled();
  });
});

describe("the application route", () => {
  const open = (verificationId: string) =>
    BackofficeVerificationApplicationPage({
      params: Promise.resolve({ tree: "admin", verificationId }),
    });

  beforeEach(() => {
    mockGetVerificationItem.mockReset();
    mockRequirePage.mockReset();
  });

  it("is not found for a malformed id, without reading anything", async () => {
    await expect(open("not-an-id")).rejects.toThrow("NOT_FOUND");
    expect(mockRequirePage).toHaveBeenCalledWith("users.verify", "admin");
    expect(mockGetVerificationItem).not.toHaveBeenCalled();
  });

  it("is not found for an id that names no application", async () => {
    mockGetVerificationItem.mockResolvedValue(null);
    await expect(open(APPLICATION_ID)).rejects.toThrow("NOT_FOUND");
    expect(mockGetVerificationItem).toHaveBeenCalledWith(APPLICATION_ID);
  });

  it("renders the application under its own key, so one applicant's form never carries to the next", async () => {
    mockGetVerificationItem.mockResolvedValue(application());
    const element = await open(APPLICATION_ID);
    expect(element.key).toBe(APPLICATION_ID);
    expect(element.props.application.id).toBe(APPLICATION_ID);
  });
});
