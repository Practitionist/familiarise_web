/** What keeps an organisation from closing: the keys the close route counts, and the words the page uses. */
import { z } from "zod";

export const CLOSING_BLOCKER_KEYS = [
  "contracts",
  "invoices",
  "purchaseOrders",
  "earnings",
  "payouts",
  "walletBalance",
  "unbilledAccruals",
  "openOverages",
  "licenceDays",
  "licenceDrafts",
] as const;
export type ClosingBlockerKey = (typeof CLOSING_BLOCKER_KEYS)[number];

export const ClosingRefusalSchema = z.object({
  counts: z.partialRecord(z.enum(CLOSING_BLOCKER_KEYS), z.number()),
});

/** `path` is under the organisation's own pages. */
const WORDS: Record<
  ClosingBlockerKey,
  { title: (n: number) => string; detail: string; path: string; link: string }
> = {
  contracts: {
    title: (n) => (n === 1 ? "A contract is open" : `${n} contracts are open`),
    detail: "End it, or delete it if it’s a draft.",
    path: "contracts",
    link: "Contracts",
  },
  invoices: {
    title: (n) =>
      n === 1 ? "An invoice isn’t paid" : `${n} invoices aren’t paid`,
    detail: "Pay what is owed.",
    path: "billing?tab=invoices",
    link: "Invoices",
  },
  purchaseOrders: {
    title: (n) =>
      n === 1
        ? "A purchase order has money left"
        : `${n} purchase orders have money left`,
    detail: "Cancel it, or delete it if nothing uses it.",
    path: "billing?tab=purchase-orders",
    link: "Purchase orders",
  },
  earnings: {
    title: (n) =>
      n === 1 ? "A session isn’t paid out" : `${n} sessions aren’t paid out`,
    detail: "They’re paid out on your next payout.",
    path: "payouts",
    link: "Payouts",
  },
  payouts: {
    title: (n) =>
      n === 1 ? "A payout is on its way" : `${n} payouts are on their way`,
    detail: "Wait for it to reach your bank.",
    path: "payouts",
    link: "Payouts",
  },
  walletBalance: {
    title: () => "Your wallet isn’t at zero",
    detail: "Use what is left, or ask us to return it.",
    path: "billing?tab=wallet",
    link: "Wallet",
  },
  unbilledAccruals: {
    title: (n) =>
      n === 1
        ? "A booking isn’t on an invoice yet"
        : `${n} bookings aren’t on an invoice yet`,
    detail: "They go on your next monthly invoice.",
    path: "billing?tab=usage",
    link: "See them",
  },
  openOverages: {
    title: (n) =>
      n === 1
        ? "An extra session isn’t settled"
        : `${n} extra sessions aren’t settled`,
    detail: "They have to be paid or put on an invoice first.",
    path: "programs",
    link: "Programs",
  },
  licenceDays: {
    title: () => "Some licence days aren’t billed yet",
    detail:
      "End your licence contract and they go on its last invoice. If it has already ended, ask us to bill them.",
    path: "contracts",
    link: "Contracts",
  },
  licenceDrafts: {
    title: (n) =>
      n === 1
        ? "A licence invoice hasn’t been sent yet"
        : `${n} licence invoices haven’t been sent yet`,
    detail:
      "Check your billing address and purchase order, then ask us to send it.",
    path: "billing?tab=invoices",
    link: "Invoices",
  },
};

/** The refusal as rows, each with a link to where it is finished; empty when the answer lists nothing. */
export function closingBlockers(
  answer: unknown,
  orgId: string,
): { title: string; detail: string; href: string; link: string }[] {
  const parsed = ClosingRefusalSchema.safeParse(answer);
  if (!parsed.success) return [];
  return CLOSING_BLOCKER_KEYS.flatMap((key) => {
    const n = parsed.data.counts[key];
    if (!n) return [];
    const { title, detail, path, link } = WORDS[key];
    return [
      {
        title: title(n),
        detail,
        href: `/dashboard/organization/${orgId}/${path}`,
        link,
      },
    ];
  });
}
