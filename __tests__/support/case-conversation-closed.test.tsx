/**
 * @vitest-environment node
 */

/**
 * On a closed case the staff composer refuses public replies up front, with a
 * note saying why, and keeps private notes available.
 */

import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({ useBackofficeCapability: () => ({ viewerId: "op-1" }) }),
);
import {
  CaseConversation,
  type ComposerMode,
} from "../../components/dashboard/backoffice/support/CaseConversation";

type CaseData = Parameters<typeof CaseConversation>[0]["data"];

function render(status: string, mode: ComposerMode): string {
  const data = {
    key: "t_1",
    kind: "case",
    // A canonical case is what unlocks private notes.
    caseId: "0f8fad5b-6bd8-4e9d-9c9f-aa1166a3cb17",
    status,
    timeline: [],
    handoffSummary: null,
  } as unknown as CaseData;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <CaseConversation
        data={data}
        mode={mode}
        onModeChange={vi.fn()}
        replyDraft="Thanks for waiting"
        onReplyDraftChange={vi.fn()}
        onReplySent={vi.fn()}
        sending={false}
        onSend={vi.fn()}
        replies={[]}
        suggested={[]}
        helpArticles={[]}
        onInsert={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("CaseConversation on a closed case", () => {
  it("disables the public reply and says private notes still work", () => {
    const html = render("CLOSED", "reply");
    expect(html).toContain("the customer can&#x27;t receive replies");
    expect(html).toContain("Private notes are still allowed");
    expect(html).toMatch(/<textarea[^>]* disabled=""/);
    expect(html).toMatch(
      /<button[^>]* disabled=""[^>]*>(?:(?!<button).)*Send reply/,
    );
  });

  it("leaves the private note composer usable", () => {
    const html = render("CLOSED", "note");
    expect(html).not.toContain("can&#x27;t receive replies");
    expect(html).not.toMatch(/<textarea[^>]* disabled=""/);
  });

  it("leaves an open case untouched", () => {
    expect(render("OPEN", "reply")).not.toMatch(/<textarea[^>]* disabled=""/);
  });
});
