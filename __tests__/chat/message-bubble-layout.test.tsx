/** Two layout rules jsdom cannot paint, pinned against the DOM the SDK's lists and cards produce. */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Virtuoso, VirtuosoMockContext } from "react-virtuoso";

const context = vi.hoisted(() => ({ message: undefined as unknown }));

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("stream-chat-react", () => ({
  Attachment: () => <a href="https://example.com">Example Domain</a>,
  useChatContext: () => ({
    client: { userID: "me" },
    channel: { cid: "messaging:dm-me-them", data: {}, getConfig: () => ({}) },
  }),
  useMessageContext: () => ({
    message: context.message,
    handleRetry: vi.fn(),
  }),
  useMessageComposerController: () => ({ setQuotedMessage: vi.fn() }),
}));

import { CustomMessage } from "@/components/chat/CustomMessage";

const css = readFileSync("app/globals.css", "utf8");

/** The app's one `.str-chat` rule whose selector matches and that sets `property`. */
function selectorOf(named: RegExp, property: string): string {
  const rules = [...css.matchAll(/\n(\.str-chat [^{},]+?)\s*\{([^{}]*)\}/g)];
  const found = rules.filter(
    ([, selector, body]) => named.test(selector) && body.includes(property),
  );
  expect(found).toHaveLength(1);
  return found[0][1];
}

it("leaves room above the first message of a team chat for its toolbar", () => {
  const selector = selectorOf(/\[data-index="0"\]/, "padding-top");
  render(
    <div className="str-chat">
      <div className="str-chat__virtual-list">
        <VirtuosoMockContext.Provider
          value={{ viewportHeight: 300, itemHeight: 50 }}
        >
          <Virtuoso
            data={["first", "second"]}
            // The SDK offsets item indexes so that older pages can be prepended.
            firstItemIndex={10_000_000}
            itemContent={(_index, text) => <p>{text}</p>}
          />
        </VirtuosoMockContext.Provider>
      </div>
    </div>,
  );
  const row = (text: string) => screen.getByText(text).parentElement!;

  expect(row("first").matches(selector)).toBe(true);
  expect(row("second").matches(selector)).toBe(false);
});

describe("a link preview", () => {
  const show = (authorId: string) => {
    context.message = {
      id: "m1",
      text: "https://example.com",
      type: "regular",
      created_at: new Date("2026-12-23T03:38:00.000Z"),
      user: { id: authorId },
      attachments: [{ og_scrape_url: "https://example.com" }],
    };
    const { container } = render(
      <div className="str-chat">
        <CustomMessage />
      </div>,
    );
    const rule = selectorOf(/attachments/, "--str-chat__text-primary:");
    const card = screen.getByRole("link", { name: "Example Domain" });
    return card.closest(rule) !== null && container.contains(card);
  };

  it("takes the bubble's text colour on the sender's own dark bubble", () => {
    expect(show("me")).toBe(true);
  });

  it("keeps the SDK's colour on a received bubble", () => {
    expect(show("them")).toBe(false);
  });
});
