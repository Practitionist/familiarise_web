/**
 * @vitest-environment jsdom
 */
/**
 * The editor's scope control sends what the routes parse, the editor groups
 * files by scope with each group's count and cap, and the booking hub groups
 * session files under their session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href }, children),
}));

import {
  MaterialScopeControl,
  MaterialsManager,
} from "@/components/offerings/editor/MaterialsManager";
import {
  ResourceSnapshot,
  SessionFiles,
} from "@/components/appointments/detail/ResourceSnapshot";
import {
  MaterialCommitSchema,
  MaterialOrderSchema,
  MaterialUpdateSchema,
  MaterialUploadUrlSchema,
} from "@/schemas/plan-materials";
import {
  groupMaterialsByScope,
  scopeFromSelection,
  type ScopeSelection,
} from "@/lib/plans/material-scope";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CLASS_OPTIONS = {
  kind: "class" as const,
  sessionCount: 4,
  sessions: [1, 2, 3, 4].map((ordinal) => ({
    ordinal,
    label: ordinal === 2 ? "Session 2 · Pricing basics" : `Session ${ordinal}`,
  })),
  batches: [
    { id: "batch-a", label: "Batch that started 3 Oct", cancelled: false },
    { id: "batch-b", label: "Batch starting 9 Jan", cancelled: false },
  ],
};

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function change(element: Element, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLSelectElement.prototype,
    "value",
  )?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("the scope control's contract with the routes", () => {
  async function pick(
    steps: ((c: HTMLDivElement) => void)[],
  ): Promise<ScopeSelection> {
    let latest: ScopeSelection = { kind: "whole" };
    function Harness() {
      const [value, setValue] = useState<ScopeSelection>({ kind: "whole" });
      latest = value;
      return (
        <MaterialScopeControl
          options={CLASS_OPTIONS}
          value={value}
          onChange={setValue}
          idPrefix="t"
        />
      );
    }
    await act(async () => root.render(<Harness />));
    for (const step of steps) {
      await act(async () => step(container));
    }
    return latest;
  }
  const oneSession = (c: HTMLDivElement) =>
    c.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click();
  const choose = (index: number, value: string) => (c: HTMLDivElement) =>
    change(c.querySelectorAll("select")[index]!, value);

  const parsesEverywhere = (scope: unknown) => {
    const file = {
      storagePath: "plans/class-plans/p/x.pdf",
      originalName: "x.pdf",
      mimeType: "application/pdf",
      fileSize: 10,
    };
    const { storagePath: _path, ...slot } = file;
    expect(MaterialCommitSchema.safeParse({ ...file, scope }).success).toBe(
      true,
    );
    expect(MaterialUploadUrlSchema.safeParse({ ...slot, scope }).success).toBe(
      true,
    );
    expect(MaterialUpdateSchema.safeParse({ scope }).success).toBe(true);
    expect(
      MaterialOrderSchema.safeParse({ orderedIds: ["m"], scope }).success,
    ).toBe(true);
  };

  it("sends no scope for the whole offering", async () => {
    const scope = scopeFromSelection("class", await pick([]));
    expect(scope).toBeNull();
    parsesEverywhere(scope);
  });

  it("sends session 2 of every batch", async () => {
    const selection = await pick([oneSession, choose(0, "2")]);
    const scope = scopeFromSelection("class", selection);
    expect(scope).toEqual({ sessionOrdinal: 2 });
    parsesEverywhere(scope);
  });

  it("sends session 2 of the batch that started 3 Oct", async () => {
    const selection = await pick([
      oneSession,
      choose(0, "2"),
      choose(1, "batch-a"),
    ]);
    expect(container.querySelectorAll("select")[1]!.textContent).toContain(
      "Batch that started 3 Oct",
    );
    const scope = scopeFromSelection("class", selection);
    expect(scope).toEqual({ sessionOrdinal: 2, classId: "batch-a" });
    parsesEverywhere(scope);
  });

  it("names a run by webinarId on a webinar plan", () => {
    const scope = scopeFromSelection("webinar", {
      kind: "session",
      ordinal: 1,
      batchId: "run-1",
    });
    expect(scope).toEqual({ sessionOrdinal: 1, webinarId: "run-1" });
    parsesEverywhere(scope);
  });
});

describe("grouping by scope", () => {
  const row = (
    id: string,
    order: number,
    scope: { sessionOrdinal?: number; classId?: string } = {},
  ) => ({
    id,
    order,
    sessionOrdinal: scope.sessionOrdinal ?? null,
    classId: scope.classId ?? null,
    webinarId: null,
  });

  it("puts the whole offering first, then sessions in order, every batch before one batch", () => {
    const groups = groupMaterialsByScope(
      [
        row("b2", 0, { sessionOrdinal: 2, classId: "batch-b" }),
        row("a2", 0, { sessionOrdinal: 2, classId: "batch-a" }),
        row("all2", 1, { sessionOrdinal: 2 }),
        row("all2-first", 0, { sessionOrdinal: 2 }),
        row("late", 0, { sessionOrdinal: 6 }),
        row("whole", 0),
      ],
      CLASS_OPTIONS,
    );
    expect(
      groups.map((g) => [
        g.label,
        g.rows.map((r) => r.id),
        g.limit,
        g.scheduled,
      ]),
    ).toEqual([
      ["Whole offering", ["whole"], 25, true],
      [
        "Session 2 · Pricing basics · All batches",
        ["all2-first", "all2"],
        10,
        true,
      ],
      [
        "Session 2 · Pricing basics · Batch that started 3 Oct",
        ["a2"],
        10,
        true,
      ],
      ["Session 2 · Pricing basics · Batch starting 9 Jan", ["b2"], 10, true],
      ["Session 6 · All batches", ["late"], 10, false],
    ]);
  });
});

describe("the editor's groups and states", () => {
  it("shows each scope with its count and cap, a missing file and a session no longer scheduled", async () => {
    const material = (
      id: string,
      extra: Partial<Record<string, unknown>> = {},
    ) => ({
      id,
      originalName: `${id}.pdf`,
      fileSize: 1024,
      mimeType: "application/pdf",
      description: null,
      order: 0,
      sessionOrdinal: null,
      classId: null,
      webinarId: null,
      isStorageMissing: false,
      ...extra,
    });
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          material("syllabus"),
          material("slides", { sessionOrdinal: 2, classId: "batch-a" }),
          material("gone", { sessionOrdinal: 2, isStorageMissing: true }),
          material("old", { sessionOrdinal: 7 }),
        ],
        scopeOptions: CLASS_OPTIONS,
      }),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MaterialsManager kind="class" planId="plan-1" />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const headings = [...container.querySelectorAll("h4")].map(
      (h) => h.textContent,
    );
    expect(headings).toEqual([
      "Whole offering1 of 25",
      "Session 2 · Pricing basics · All batches1 of 10",
      "Session 2 · Pricing basics · Batch that started 3 Oct1 of 10",
      "Session 7 · All batches1 of 10· Session no longer scheduled",
    ]);
    expect(container.textContent).toContain(
      "File missing. Nobody can open it until you replace it.",
    );
    expect(container.textContent).toContain("learners don't see these files");
    expect(container.textContent).toContain("Who gets these files");
  });
});

describe("the booking hub", () => {
  it("lists whole-offering files, then each session's files with batch-only and missing states", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/materials")
        ? {
            ok: true,
            json: async () => ({
              materials: [
                {
                  id: "whole",
                  name: "Syllabus.pdf",
                  mimeType: "application/pdf",
                  fileSize: 1024,
                  description: null,
                  isStorageMissing: false,
                },
              ],
              sessions: [
                {
                  ordinal: 2,
                  label: "Session 2 · Pricing basics",
                  occurrenceId: "occ-2",
                  scheduled: true,
                  materials: [
                    {
                      id: "s2",
                      name: "Slides.pdf",
                      mimeType: "application/pdf",
                      fileSize: 1024,
                      description: null,
                      isStorageMissing: false,
                      batchOnly: true,
                    },
                    {
                      id: "s2-gone",
                      name: "Worksheet.pdf",
                      mimeType: "application/pdf",
                      fileSize: 1024,
                      description: null,
                      isStorageMissing: true,
                      batchOnly: false,
                    },
                  ],
                },
              ],
            }),
          }
        : { ok: false, status: 404, json: async () => ({ code: "NOT_FOUND" }) },
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <ResourceSnapshot
            appointmentId="appt-1"
            supportsDocuments={false}
            hrefs={{ documents: "/d", recordings: "/r" }}
            withheld={null}
          />
          <SessionFiles appointmentId="appt-1" occurrenceId="occ-2" />
          <SessionFiles appointmentId="appt-1" occurrenceId="occ-3" />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Session 2 · Pricing basics");
    expect(text).toContain("This batch only");
    expect(text).toContain("File missing");
    // The learner reads why as text, not only in a hover tooltip.
    expect(text).toContain(
      "File missing. It can't be opened until the host uploads it again.",
    );
    expect(text).toContain("2 files for this session");
    expect(
      container.querySelectorAll('[aria-label^="Files for"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('a[href="/files/materials/s2-gone"]'),
    ).toBeNull();
  });
});
