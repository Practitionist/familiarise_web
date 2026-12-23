/**
 * @vitest-environment node
 */

/**
 * The digital product receipt is rendered before the settling transaction,
 * staged through the outbox on that transaction at most once per purchase,
 * links to the buyer's library, never to a file, and is a required notice no
 * notification preference skips.
 */

import { expect, it, vi } from "vitest";
const mockStage = vi.hoisted(() => vi.fn());
const mockClaims: string[] = vi.hoisted(() => []);
const mockPreferences: { row: object | null } = vi.hoisted(() => ({
  row: null,
}));

vi.mock("../../lib/email/deliver", async () => ({
  deliver: vi.fn(),
  stage: (...args: unknown[]) => mockStage(...args),
  ...(
    await vi.importActual<typeof import("../fixtures/bulk-staging")>(
      "../fixtures/bulk-staging",
    )
  ).bulkStagingVia((...args: unknown[]) => mockStage(...args)),
  attempt: vi.fn(),
}));
// react-email's node render needs a dynamic import jest cannot service.
vi.mock("../../lib/email/render", () => ({
  renderEmail: async (element: import("react").ReactElement) => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const html = renderToStaticMarkup(element);
    return { html, text: html };
  },
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    user: {
      findMany: async () => [
        {
          id: "buyer_1",
          email: "buyer_1@example.com",
          name: "Asha",
          timezone: "Asia/Kolkata",
          notificationPreferences: mockPreferences.row,
        },
      ],
    },
    idempotencyRecord: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in
          .filter((key) => mockClaims.includes(key))
          .map(() => ({ userId: "buyer_1" })),
      // skipDuplicates: an existing claim is not returned.
      createManyAndReturn: async ({ data }: { data: { key: string }[] }) => {
        const fresh = data.filter((d) => !mockClaims.includes(d.key));
        mockClaims.push(...fresh.map((d) => d.key));
        return fresh.map(() => ({ userId: "buyer_1" }));
      },
    },
    $transaction: (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { __esModule: true, default: db };
});
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import prisma from "@/lib/prisma";
import {
  prepareDigitalProductPurchaseEmail,
  stageDigitalProductPurchaseEmail,
} from "@/lib/email/senders/money";

it("stages one receipt per purchase, linking the library and no file", async () => {
  mockStage.mockResolvedValue({ id: "fe_1", idempotencyKey: "k" });
  const args = {
    purchaseId: "dpp_1",
    buyerId: "buyer_1",
    productTitle: "Interview workbook",
    creatorName: "Ravi",
    amountPaise: 49_900,
    libraryHref: "/dashboard/go/library?tab=purchases",
  };

  const receipt = await prepareDigitalProductPurchaseEmail(args);
  const first = await stageDigitalProductPurchaseEmail(prisma, receipt);
  expect(first).toHaveLength(1);
  const [message, emailType, opts] = mockStage.mock.calls[0];
  expect(emailType).toBe("DIGITAL_PRODUCT_PURCHASED");
  expect(opts).toMatchObject({
    entityRef: "digital-product-purchase:dpp_1",
    tx: prisma,
  });
  expect(message.subject).toBe("Your purchase: Interview workbook");
  expect(message.html).toContain("/dashboard/go/library?tab=purchases");
  expect(message.html).toContain("₹499.00");
  expect(message.html).not.toContain("/download");
  // The receipt states the same refund rule as the product page.
  expect(message.html).toContain(
    "You can ask for a refund until you first play or download a file.",
  );

  // A re-run of the capture or claim stages nothing.
  expect(await stageDigitalProductPurchaseEmail(prisma, receipt)).toEqual([]);
  expect(mockStage).toHaveBeenCalledTimes(1);
});

it("stages the receipt even when the buyer turned payment emails off", async () => {
  mockStage.mockResolvedValue({ id: "fe_2", idempotencyKey: "k2" });
  mockPreferences.row = {
    allNotifications: false,
    emailEnabled: false,
    paymentNotifications: false,
  };
  const receipt = await prepareDigitalProductPurchaseEmail({
    purchaseId: "dpp_2",
    buyerId: "buyer_1",
    productTitle: "Interview workbook",
    creatorName: null,
    amountPaise: 0,
    libraryHref: "/dashboard/go/library?tab=purchases",
  });
  expect(await stageDigitalProductPurchaseEmail(prisma, receipt)).toHaveLength(
    1,
  );
  expect(mockStage.mock.calls.at(-1)?.[0].html).not.toContain("unsubscribe");
});
