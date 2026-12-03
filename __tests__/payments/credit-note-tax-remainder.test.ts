/**
 * @jest-environment node
 *
 * A sale returned in stages: the credit note that completes the credit takes
 * what is left of each tax head, so the notes sum to the invoice to the paisa.
 */
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEventSafe: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/payments/billing/credit-note-numbering", () => {
  let next = 0;
  return {
    generateConsumerCreditNoteNumber: jest.fn(async () => {
      next += 1;
      return {
        creditNoteNumber: `FAM-CN-2026-${String(next).padStart(4, "0")}`,
        fiscalYear: 2026,
      };
    }),
  };
});

import { txDouble } from "../fixtures/tx-double";
import {
  deriveConsumerCreditNoteAmounts,
  mintConsumerCreditNote,
  type ConsumerCreditNoteAmounts,
} from "@/lib/payments/billing/consumer-invoice";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";

type Invoice = {
  invoiceTotalPaise: number;
  invoiceCgstPaise: number;
  invoiceSgstPaise: number;
  invoiceIgstPaise: number;
};

/** ₹999.99 charged, ₹152.54 of it IGST: taxable ₹847.45. */
const INTER_STATE: Invoice = {
  invoiceTotalPaise: 99_999,
  invoiceCgstPaise: 0,
  invoiceSgstPaise: 0,
  invoiceIgstPaise: 15_254,
};

/** ₹590.01 charged, ₹90.01 of it tax, an odd paisa: CGST ₹45.00, SGST ₹45.01. */
const INTRA_STATE: Invoice = {
  invoiceTotalPaise: 59_001,
  invoiceCgstPaise: 4_500,
  invoiceSgstPaise: 4_501,
  invoiceIgstPaise: 0,
};

/** Three of seven sessions, three more, then the last one. */
const INTER_STATE_STAGES = [42_856, 42_856, 14_287];
const INTRA_STATE_STAGES = [25_286, 25_286, 8_429];

/** Issue the notes one after another, each seeing the ones before it. */
function creditInStages(
  invoice: Invoice,
  requests: number[],
): ConsumerCreditNoteAmounts[] {
  const notes: ConsumerCreditNoteAmounts[] = [];
  for (const requestedPaise of requests) {
    const derived = deriveConsumerCreditNoteAmounts({
      ...invoice,
      alreadyCreditedPaise: notes.reduce((s, n) => s + n.creditedTotalPaise, 0),
      alreadyCreditedTax: {
        cgstPaise: notes.reduce((s, n) => s + n.cgstPaise, 0),
        sgstPaise: notes.reduce((s, n) => s + n.sgstPaise, 0),
        igstPaise: notes.reduce((s, n) => s + n.igstPaise, 0),
      },
      requestedPaise,
    });
    if (derived.outcome !== "CREDIT") {
      throw new Error(`expected a credit, got ${derived.outcome}`);
    }
    notes.push(derived.amounts);
  }
  return notes;
}

const sumOf = (
  notes: ConsumerCreditNoteAmounts[],
  key: keyof ConsumerCreditNoteAmounts,
): number => notes.reduce((s, n) => s + n[key], 0);

describe("a sale returned in stages", () => {
  it("credits an inter-state invoice's IGST to the paisa across three notes", () => {
    const notes = creditInStages(INTER_STATE, INTER_STATE_STAGES);

    expect(notes).toEqual([
      {
        creditedTotalPaise: 42_856,
        taxableValuePaise: 36_319,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 6_537,
      },
      {
        creditedTotalPaise: 42_856,
        taxableValuePaise: 36_319,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 6_537,
      },
      {
        creditedTotalPaise: 14_287,
        taxableValuePaise: 12_107,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 2_180,
      },
    ]);
    expect(sumOf(notes, "igstPaise")).toBe(15_254);
    expect(sumOf(notes, "taxableValuePaise")).toBe(84_745);
    expect(sumOf(notes, "creditedTotalPaise")).toBe(99_999);
  });

  it("credits each of an intra-state invoice's heads to the paisa when the tax is odd", () => {
    const notes = creditInStages(INTRA_STATE, INTRA_STATE_STAGES);

    expect(notes).toEqual([
      {
        creditedTotalPaise: 25_286,
        taxableValuePaise: 21_429,
        cgstPaise: 1_928,
        sgstPaise: 1_929,
        igstPaise: 0,
      },
      {
        creditedTotalPaise: 25_286,
        taxableValuePaise: 21_429,
        cgstPaise: 1_928,
        sgstPaise: 1_929,
        igstPaise: 0,
      },
      {
        creditedTotalPaise: 8_429,
        taxableValuePaise: 7_142,
        cgstPaise: 644,
        sgstPaise: 643,
        igstPaise: 0,
      },
    ]);
    expect(sumOf(notes, "cgstPaise")).toBe(4_500);
    expect(sumOf(notes, "sgstPaise")).toBe(4_501);
    expect(sumOf(notes, "taxableValuePaise")).toBe(50_000);
    expect(sumOf(notes, "creditedTotalPaise")).toBe(59_001);
  });

  it("gives the completing note the remainder when the request overshoots what is left", () => {
    const notes = creditInStages(INTRA_STATE, [30_000, 40_000]);

    expect(notes[1]).toEqual({
      creditedTotalPaise: 29_001,
      taxableValuePaise: 24_576,
      cgstPaise: 2_212,
      sgstPaise: 2_213,
      igstPaise: 0,
    });
    expect(sumOf(notes, "cgstPaise")).toBe(4_500);
    expect(sumOf(notes, "sgstPaise")).toBe(4_501);
  });

  it("credits a single full return exactly as the invoice reads", () => {
    expect(creditInStages(INTRA_STATE, [59_001])).toEqual([
      {
        creditedTotalPaise: 59_001,
        taxableValuePaise: 50_000,
        cgstPaise: 4_500,
        sgstPaise: 4_501,
        igstPaise: 0,
      },
    ]);
    expect(creditInStages(INTER_STATE, [99_999])).toEqual([
      {
        creditedTotalPaise: 99_999,
        taxableValuePaise: 84_745,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 15_254,
      },
    ]);
  });

  it("prorates a note that leaves part of the invoice uncredited", () => {
    const notes = creditInStages(INTER_STATE, [42_856, 42_856, 14_286]);

    expect(notes[2]).toEqual({
      creditedTotalPaise: 14_286,
      taxableValuePaise: 12_107,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 2_179,
    });
    expect(sumOf(notes, "igstPaise")).toBe(15_253);
  });

  it("allocates nothing more once the invoice is credited in full", () => {
    expect(
      deriveConsumerCreditNoteAmounts({
        ...INTER_STATE,
        alreadyCreditedPaise: 99_999,
        alreadyCreditedTax: { cgstPaise: 0, sgstPaise: 0, igstPaise: 15_254 },
        requestedPaise: 14_287,
      }),
    ).toEqual({ outcome: "FULLY_CREDITED" });
  });

  it("prorates the completing note when a commercial note already took part of the invoice", () => {
    // 85,712 of the invoice went on notes that carried no tax.
    const derived = deriveConsumerCreditNoteAmounts({
      ...INTER_STATE,
      alreadyCreditedPaise: 85_712,
      alreadyCreditedTax: null,
      requestedPaise: 14_287,
    });

    expect(derived).toEqual({
      outcome: "CREDIT",
      amounts: {
        creditedTotalPaise: 14_287,
        taxableValuePaise: 12_108,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 2_179,
      },
    });
  });

  it("prorates the completing note when the tax left is more than the note itself", () => {
    // ₹11.80 with ₹1.80 IGST; three notes of ₹3.93 each floor 59.9p of tax to 59p.
    const invoice: Invoice = {
      invoiceTotalPaise: 1_180,
      invoiceCgstPaise: 0,
      invoiceSgstPaise: 0,
      invoiceIgstPaise: 180,
    };
    const notes = creditInStages(invoice, [393, 393, 393, 1]);

    expect(notes[3]).toEqual({
      creditedTotalPaise: 1,
      taxableValuePaise: 1,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
    });
    expect(sumOf(notes, "igstPaise")).toBe(177);
  });

  it("prorates the completing note when earlier notes already credited a head past the invoice", () => {
    // ₹11.80 with CGST 90p and SGST 90p; nineteen notes of 59p carry CGST 4p, SGST 5p each.
    const invoice: Invoice = {
      invoiceTotalPaise: 1_180,
      invoiceCgstPaise: 90,
      invoiceSgstPaise: 90,
      invoiceIgstPaise: 0,
    };
    const notes = creditInStages(invoice, Array<number>(20).fill(59));

    expect(sumOf(notes.slice(0, 19), "sgstPaise")).toBe(95);
    expect(notes[19]).toEqual({
      creditedTotalPaise: 59,
      taxableValuePaise: 50,
      cgstPaise: 4,
      sgstPaise: 5,
      igstPaise: 0,
    });
  });
});

type NoteRow = {
  id: string;
  refundId: string | null;
  disputeId: string | null;
  isCommercial: boolean;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
};

/** A transaction that keeps the notes it is asked to create and sums them on request. */
function invoiceTx(invoice: {
  supplyDate: Date;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}) {
  const notes: NoteRow[] = [];
  const aggregate = jest.fn(
    async (args: {
      where: { consumerInvoiceId: string; isCommercial: boolean };
      _sum: Partial<Record<keyof NoteRow, true>>;
    }) => {
      const rows = notes.filter(
        (n) => n.isCommercial === args.where.isCommercial,
      );
      const sums: Record<string, bigint | null> = {};
      for (const key of Object.keys(args._sum) as (keyof NoteRow)[]) {
        sums[key] =
          rows.length === 0
            ? null
            : BigInt(rows.reduce((s, n) => s + (n[key] as number), 0));
      }
      return { _sum: sums };
    },
  );
  const create = jest.fn(async ({ data }: { data: Omit<NoteRow, "id"> }) => {
    const row = { ...data, id: `ccn_${notes.length + 1}` };
    notes.push(row);
    return { id: row.id };
  });
  const tx = txDouble({
    consumerCreditNote: {
      findUnique: jest.fn(
        async ({ where }: { where: { refundId?: string } }) =>
          notes.find((n) => n.refundId === where.refundId) ?? null,
      ),
      aggregate,
      create,
    },
    consumerInvoice: {
      findUnique: jest.fn().mockResolvedValue({ id: "ci_1", ...invoice }),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
  });
  return { tx, notes, aggregate, create };
}

const figures = (n: NoteRow) => ({
  isCommercial: n.isCommercial,
  taxableValuePaise: n.taxableValuePaise,
  cgstPaise: n.cgstPaise,
  sgstPaise: n.sgstPaise,
  igstPaise: n.igstPaise,
  totalPaise: n.totalPaise,
});

describe("minting the notes of a staged return", () => {
  /** ₹999.99 with CGST ₹76.27 and SGST ₹76.27, supplied in FY 2026-27. */
  const INVOICE = {
    supplyDate: new Date("2026-10-17T06:00:00Z"),
    taxableValuePaise: 84_745,
    cgstPaise: 7_627,
    sgstPaise: 7_627,
    igstPaise: 0,
    totalPaise: 99_999,
  };
  const BEFORE_CUTOFF = new Date("2026-12-03T06:00:00Z");
  const AFTER_CUTOFF = new Date("2027-12-03T06:00:00Z");

  const mint = (
    tx: ReturnType<typeof invoiceTx>["tx"],
    refundId: string,
    amountPaise: number,
    now: Date,
  ) =>
    mintConsumerCreditNote(tx, {
      paymentId: "pay_1",
      refundId,
      amountPaise,
      reason: "sessions returned",
      now,
    });

  it("reads the heads already credited on the transaction and ends every head at the invoice's", async () => {
    const { tx, notes, aggregate } = invoiceTx(INVOICE);

    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_3", 14_287, BEFORE_CUTOFF);

    expect(notes.map(figures)).toEqual([
      {
        isCommercial: false,
        taxableValuePaise: 36_319,
        cgstPaise: 3_268,
        sgstPaise: 3_269,
        igstPaise: 0,
        totalPaise: 42_856,
      },
      {
        isCommercial: false,
        taxableValuePaise: 36_319,
        cgstPaise: 3_268,
        sgstPaise: 3_269,
        igstPaise: 0,
        totalPaise: 42_856,
      },
      {
        isCommercial: false,
        taxableValuePaise: 12_107,
        cgstPaise: 1_091,
        sgstPaise: 1_089,
        igstPaise: 0,
        totalPaise: 14_287,
      },
    ]);
    expect(notes.reduce((s, n) => s + n.cgstPaise, 0)).toBe(7_627);
    expect(notes.reduce((s, n) => s + n.sgstPaise, 0)).toBe(7_627);
    expect(notes.reduce((s, n) => s + n.taxableValuePaise, 0)).toBe(84_745);
    expect(aggregate).toHaveBeenCalledWith({
      where: { consumerInvoiceId: "ci_1", isCommercial: false },
      _sum: {
        totalPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
      },
    });
  });

  it("returns the same note on a replay of the completing refund and mints nothing", async () => {
    const { tx, notes, create } = invoiceTx(INVOICE);
    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, BEFORE_CUTOFF);
    const first = await mint(tx, "rf_3", 14_287, BEFORE_CUTOFF);

    const replay = await mint(tx, "rf_3", 14_287, BEFORE_CUTOFF);

    expect(replay).toEqual({ consumerCreditNoteId: "ccn_3" });
    expect(first).toEqual({ consumerCreditNoteId: "ccn_3" });
    expect(create).toHaveBeenCalledTimes(3);
    expect(notes.reduce((s, n) => s + n.cgstPaise + n.sgstPaise, 0)).toBe(
      15_254,
    );
  });

  it("refuses a further refund once the staged notes have credited the invoice in full", async () => {
    const { tx, create } = invoiceTx(INVOICE);
    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_3", 14_287, BEFORE_CUTOFF);

    const extra = await mint(tx, "rf_4", 14_287, BEFORE_CUTOFF);

    expect(extra).toEqual({ consumerCreditNoteId: null });
    expect(create).toHaveBeenCalledTimes(3);
    expect(recordSystemEventSafe).toHaveBeenCalledTimes(1);
  });

  it("leaves the invoice's taxable value exactly credited when the completing note is commercial", async () => {
    const { tx, notes } = invoiceTx(INVOICE);
    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, BEFORE_CUTOFF);

    await mint(tx, "rf_3", 14_287, AFTER_CUTOFF);

    expect(figures(notes[2])).toEqual({
      isCommercial: true,
      taxableValuePaise: 12_107,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      totalPaise: 12_107,
    });
    expect(notes.reduce((s, n) => s + n.taxableValuePaise, 0)).toBe(84_745);
  });

  it("prorates the completing note after an earlier commercial one", async () => {
    const { tx, notes } = invoiceTx(INVOICE);
    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, AFTER_CUTOFF);

    await mint(tx, "rf_3", 14_287, AFTER_CUTOFF);

    expect(notes.map(figures).slice(1)).toEqual([
      {
        isCommercial: true,
        taxableValuePaise: 36_319,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 36_319,
      },
      {
        isCommercial: true,
        taxableValuePaise: 12_108,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 12_108,
      },
    ]);
  });
});
