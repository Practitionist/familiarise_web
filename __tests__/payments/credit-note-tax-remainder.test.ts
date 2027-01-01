/**
 * @vitest-environment node
 *
 * A sale returned in stages: each credit note's tax on a head is the tax due on
 * everything returned so far, less the tax already credited on that head. No
 * head ever goes past the invoice's, and the notes of a full return sum to it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/payments/billing/credit-note-numbering", () => {
  let next = 0;
  return {
    generateConsumerCreditNoteNumber: vi.fn(async () => {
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
import { runOnRealMoney } from "../fixtures/gst-registered";

runOnRealMoney();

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
      commercialGrossPaise: 0,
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

const note = (
  creditedTotalPaise: number,
  taxableValuePaise: number,
  cgstPaise: number,
  sgstPaise: number,
  igstPaise: number,
): ConsumerCreditNoteAmounts => ({
  creditedTotalPaise,
  taxableValuePaise,
  cgstPaise,
  sgstPaise,
  igstPaise,
});

/** ₹11.80 charged, ₹1.80 of it tax. */
const SMALL_INTER_STATE: Invoice = {
  invoiceTotalPaise: 1_180,
  invoiceCgstPaise: 0,
  invoiceSgstPaise: 0,
  invoiceIgstPaise: 180,
};
const SMALL_INTRA_STATE: Invoice = {
  invoiceTotalPaise: 1_180,
  invoiceCgstPaise: 90,
  invoiceSgstPaise: 90,
  invoiceIgstPaise: 0,
};

describe("a sale returned in stages", () => {
  it("credits ₹1.80 of IGST as 0.60, 0.60, 0.60 and 0.00 over notes of 3.93, 3.93, 3.93 and 0.01", () => {
    const notes = creditInStages(SMALL_INTER_STATE, [393, 393, 393, 1]);

    expect(notes).toEqual([
      note(393, 333, 0, 0, 60),
      note(393, 333, 0, 0, 60),
      note(393, 333, 0, 0, 60),
      note(1, 1, 0, 0, 0),
    ]);
    expect(sumOf(notes, "igstPaise")).toBe(180);
    expect(sumOf(notes, "taxableValuePaise")).toBe(1_000);
  });

  it("credits an inter-state invoice's IGST to the paisa across three notes", () => {
    const notes = creditInStages(INTER_STATE, INTER_STATE_STAGES);

    expect(notes).toEqual([
      note(42_856, 36_319, 0, 0, 6_537),
      note(42_856, 36_318, 0, 0, 6_538),
      note(14_287, 12_108, 0, 0, 2_179),
    ]);
    expect(sumOf(notes, "igstPaise")).toBe(15_254);
    expect(sumOf(notes, "taxableValuePaise")).toBe(84_745);
    expect(sumOf(notes, "creditedTotalPaise")).toBe(99_999);
  });

  it("credits each of an intra-state invoice's heads to the paisa when the tax is odd", () => {
    const notes = creditInStages(INTRA_STATE, INTRA_STATE_STAGES);

    expect(notes).toEqual([
      note(25_286, 21_428, 1_929, 1_929, 0),
      note(25_286, 21_429, 1_928, 1_929, 0),
      note(8_429, 7_143, 643, 643, 0),
    ]);
    expect(sumOf(notes, "cgstPaise")).toBe(4_500);
    expect(sumOf(notes, "sgstPaise")).toBe(4_501);
    expect(sumOf(notes, "taxableValuePaise")).toBe(50_000);
    expect(sumOf(notes, "creditedTotalPaise")).toBe(59_001);
  });

  it("caps a request that overshoots what is left, and that note brings every head to the invoice's", () => {
    const notes = creditInStages(INTRA_STATE, [30_000, 40_000]);

    expect(notes).toEqual([
      note(30_000, 25_423, 2_288, 2_289, 0),
      note(29_001, 24_577, 2_212, 2_212, 0),
    ]);
    expect(sumOf(notes, "cgstPaise")).toBe(4_500);
    expect(sumOf(notes, "sgstPaise")).toBe(4_501);
  });

  it("credits a single full return exactly as the invoice reads", () => {
    expect(creditInStages(INTRA_STATE, [59_001])).toEqual([
      note(59_001, 50_000, 4_500, 4_501, 0),
    ]);
    expect(creditInStages(INTER_STATE, [99_999])).toEqual([
      note(99_999, 84_745, 0, 0, 15_254),
    ]);
  });

  it("credits the tax due on what has been returned so far when part of the invoice is left", () => {
    const notes = creditInStages(INTER_STATE, [42_856, 42_856, 14_286]);

    // 99,998 of 99,999 returned: 15,253.85 of tax is due, which rounds to the whole 15,254.
    expect(notes[2]).toEqual(note(14_286, 12_107, 0, 0, 2_179));
    expect(sumOf(notes, "igstPaise")).toBe(15_254);
  });

  it("allocates nothing more once the invoice is credited in full", () => {
    expect(
      deriveConsumerCreditNoteAmounts({
        ...INTER_STATE,
        alreadyCreditedPaise: 99_999,
        alreadyCreditedTax: { cgstPaise: 0, sgstPaise: 0, igstPaise: 15_254 },
        commercialGrossPaise: 0,
        requestedPaise: 14_287,
      }),
    ).toEqual({ outcome: "FULLY_CREDITED", headOverCredited: false });
  });

  it("never lets a head pass the invoice's over twenty equal notes, and ends each head on it", () => {
    const notes = creditInStages(SMALL_INTRA_STATE, Array<number>(20).fill(59));

    let cgst = 0;
    let sgst = 0;
    for (const n of notes) {
      cgst += n.cgstPaise;
      sgst += n.sgstPaise;
      expect(cgst).toBeLessThanOrEqual(90);
      expect(sgst).toBeLessThanOrEqual(90);
    }
    expect([cgst, sgst, sumOf(notes, "taxableValuePaise")]).toEqual([
      90, 90, 1_000,
    ]);
  });

  it("keeps a one-paisa note's tax within the note when both heads fall due on it, and the next note carries the other", () => {
    // Six paise, all of it tax: both heads fall due on the first, third and fifth paisa.
    const notes = creditInStages(
      {
        invoiceTotalPaise: 6,
        invoiceCgstPaise: 3,
        invoiceSgstPaise: 3,
        invoiceIgstPaise: 0,
      },
      [1, 1, 1, 1, 1, 1],
    );

    expect(notes).toEqual([
      note(1, 0, 1, 0, 0),
      note(1, 0, 0, 1, 0),
      note(1, 0, 1, 0, 0),
      note(1, 0, 0, 1, 0),
      note(1, 0, 1, 0, 0),
      note(1, 0, 0, 1, 0),
    ]);
  });

  it("holds for any split of any invoice: no head over at any step, no negative taxable value, every head exact at the end", () => {
    // A fixed-seed generator, so a failure names the same case on every run.
    let state = 20261204;
    const next = (bound: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % bound;
    };
    for (let run = 0; run < 3_000; run++) {
      const total = 1 + next(3_000);
      const tax = next(total + 1);
      const interState = next(2) === 0;
      const cgst = interState ? 0 : Math.floor(tax / 2);
      const invoice: Invoice = {
        invoiceTotalPaise: total,
        invoiceCgstPaise: cgst,
        invoiceSgstPaise: interState ? 0 : tax - cgst,
        invoiceIgstPaise: interState ? tax : 0,
      };
      const requests: number[] = [];
      for (let left = total; left > 0;) {
        const request = Math.min(left, next(3) === 0 ? 1 : 1 + next(left));
        requests.push(request);
        left -= request;
      }

      const notes = creditInStages(invoice, requests);

      const credited = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
      for (const n of notes) {
        credited.cgstPaise += n.cgstPaise;
        credited.sgstPaise += n.sgstPaise;
        credited.igstPaise += n.igstPaise;
        const within =
          n.taxableValuePaise >= 0 &&
          credited.cgstPaise <= invoice.invoiceCgstPaise &&
          credited.sgstPaise <= invoice.invoiceSgstPaise &&
          credited.igstPaise <= invoice.invoiceIgstPaise;
        if (!within) throw new Error(JSON.stringify({ invoice, requests }));
      }
      expect({ invoice, requests, credited }).toEqual({
        invoice,
        requests,
        credited: {
          cgstPaise: invoice.invoiceCgstPaise,
          sgstPaise: invoice.invoiceSgstPaise,
          igstPaise: invoice.invoiceIgstPaise,
        },
      });
    }
  });
});

describe("notes issued under the earlier rules", () => {
  const derive = (
    invoice: Invoice,
    alreadyCreditedPaise: number,
    alreadyCreditedTax: {
      cgstPaise: number;
      sgstPaise: number;
      igstPaise: number;
    },
    requestedPaise: number,
    commercialGrossPaise = 0,
  ) =>
    deriveConsumerCreditNoteAmounts({
      ...invoice,
      alreadyCreditedPaise,
      alreadyCreditedTax,
      commercialGrossPaise,
      requestedPaise,
    });

  it("catches up tax an earlier note left short, when the note is large enough to carry it", () => {
    // Two earlier notes of ₹3.93 carried 0.59 each where 0.60 was due.
    expect(
      derive(
        SMALL_INTER_STATE,
        786,
        { cgstPaise: 0, sgstPaise: 0, igstPaise: 118 },
        393,
      ),
    ).toEqual({
      outcome: "CREDIT",
      amounts: note(393, 331, 0, 0, 62),
      headOverCredited: false,
    });
  });

  it("carries no more tax than the note's own total, so a shortfall larger than the last note stays short", () => {
    // ₹1.77 of ₹1.80 credited over ₹11.79; the last paisa can carry one paisa of tax.
    expect(
      derive(
        SMALL_INTER_STATE,
        1_179,
        { cgstPaise: 0, sgstPaise: 0, igstPaise: 177 },
        1,
      ),
    ).toEqual({
      outcome: "CREDIT",
      amounts: note(1, 0, 0, 0, 1),
      headOverCredited: false,
    });
  });

  it("credits nothing on a head already past the invoice's, never a negative, and says so", () => {
    // Nineteen earlier notes of 0.59 carried CGST 0.04 and SGST 0.05 each: SGST 0.95 on a 0.90 head.
    expect(
      derive(
        SMALL_INTRA_STATE,
        1_121,
        { cgstPaise: 76, sgstPaise: 95, igstPaise: 0 },
        59,
      ),
    ).toEqual({
      outcome: "CREDIT",
      amounts: note(59, 45, 14, 0, 0),
      headOverCredited: true,
    });
  });

  it("says a head is past the invoice's when the earlier notes already credited the invoice in full", () => {
    // Twenty earlier notes of 0.59 carried CGST 0.04 and SGST 0.05 each: SGST 1.00 on a 0.90 head.
    expect(
      derive(
        SMALL_INTRA_STATE,
        1_180,
        { cgstPaise: 80, sgstPaise: 100, igstPaise: 0 },
        59,
      ),
    ).toEqual({ outcome: "FULLY_CREDITED", headOverCredited: true });
  });

  it("credits nothing on a head that is ahead of what is due but within the invoice's, without a finding", () => {
    expect(
      derive(
        SMALL_INTRA_STATE,
        590,
        { cgstPaise: 40, sgstPaise: 50, igstPaise: 0 },
        59,
      ),
    ).toEqual({
      outcome: "CREDIT",
      amounts: note(59, 49, 10, 0, 0),
      headOverCredited: false,
    });
  });

  it("does not pick up the tax a commercial note could not carry", () => {
    // 85,712 of the invoice went on commercial notes, which carry no tax.
    expect(
      derive(
        INTER_STATE,
        85_712,
        { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 },
        14_287,
        85_712,
      ),
    ).toEqual({
      outcome: "CREDIT",
      amounts: note(14_287, 12_108, 0, 0, 2_179),
      headOverCredited: false,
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
  suppliedAt: Date;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}) {
  const notes: NoteRow[] = [];
  const aggregate = vi.fn(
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
  const create = vi.fn(async ({ data }: { data: Omit<NoteRow, "id"> }) => {
    const row = { ...data, id: `ccn_${notes.length + 1}` };
    notes.push(row);
    return { id: row.id };
  });
  const tx = txDouble({
    consumerCreditNote: {
      findUnique: vi.fn(
        async ({ where }: { where: { refundId?: string } }) =>
          notes.find((n) => n.refundId === where.refundId) ?? null,
      ),
      aggregate,
      create,
    },
    consumerInvoice: {
      findUnique: vi.fn().mockResolvedValue({
        id: "ci_1",
        ...invoice,
        payment: { capturedAt: null, createdAt: new Date() },
      }),
    },
    systemEvent: {
      // The finding written earlier in this test, as the table would return it.
      findFirst: vi.fn(
        async ({ where }: { where: { correlationId: string } }) =>
          vi
            .mocked(recordSystemEventSafe, { deep: true })
            .mock.calls.some(
              ([event]) => event.correlationId === where.correlationId,
            )
            ? { id: "evt_1" }
            : null,
      ),
    },
    $executeRaw: vi.fn().mockResolvedValue(1),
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

beforeEach(() => {
  vi.mocked(recordSystemEventSafe, { deep: true }).mockClear();
});

describe("minting the notes of a staged return", () => {
  /** ₹999.99 with CGST ₹76.27 and SGST ₹76.27, supplied in FY 2026-27. */
  const INVOICE = {
    suppliedAt: new Date("2026-10-17T06:00:00Z"),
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
        taxableValuePaise: 36_318,
        cgstPaise: 3_269,
        sgstPaise: 3_269,
        igstPaise: 0,
        totalPaise: 42_856,
      },
      {
        isCommercial: false,
        taxableValuePaise: 36_320,
        cgstPaise: 3_268,
        sgstPaise: 3_268,
        igstPaise: 0,
        totalPaise: 42_856,
      },
      {
        isCommercial: false,
        taxableValuePaise: 12_107,
        cgstPaise: 1_090,
        sgstPaise: 1_090,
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

  it("keeps the taxable value exact when a commercial note is followed by another", async () => {
    const { tx, notes } = invoiceTx(INVOICE);
    await mint(tx, "rf_1", 42_856, BEFORE_CUTOFF);
    await mint(tx, "rf_2", 42_856, AFTER_CUTOFF);

    await mint(tx, "rf_3", 14_287, AFTER_CUTOFF);

    expect(notes.map(figures).slice(1)).toEqual([
      {
        isCommercial: true,
        taxableValuePaise: 36_320,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 36_320,
      },
      {
        isCommercial: true,
        taxableValuePaise: 12_107,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 12_107,
      },
    ]);
    expect(notes.reduce((s, n) => s + n.taxableValuePaise, 0)).toBe(84_745);
  });

  it("raises one finding per invoice, not per note, when a head was already credited past the invoice's", async () => {
    // ₹11.80 with CGST 0.90 and SGST 0.90; nineteen earlier notes of 0.59 carried CGST 0.04 and SGST 0.05 each.
    const { tx, notes } = invoiceTx({
      suppliedAt: new Date("2026-10-17T06:00:00Z"),
      taxableValuePaise: 1_000,
      cgstPaise: 90,
      sgstPaise: 90,
      igstPaise: 0,
      totalPaise: 1_180,
    });
    for (let i = 1; i <= 19; i++) {
      notes.push({
        id: `old_${i}`,
        refundId: `rf_old_${i}`,
        disputeId: null,
        isCommercial: false,
        taxableValuePaise: 50,
        cgstPaise: 4,
        sgstPaise: 5,
        igstPaise: 0,
        totalPaise: 59,
      });
    }

    await mint(tx, "rf_a", 30, BEFORE_CUTOFF);
    await mint(tx, "rf_b", 29, BEFORE_CUTOFF);

    expect(notes.slice(19).map(figures)).toEqual([
      {
        isCommercial: false,
        taxableValuePaise: 18,
        cgstPaise: 12,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 30,
      },
      {
        isCommercial: false,
        taxableValuePaise: 27,
        cgstPaise: 2,
        sgstPaise: 0,
        igstPaise: 0,
        totalPaise: 29,
      },
    ]);
    expect(recordSystemEventSafe).toHaveBeenCalledTimes(1);
    expect(recordSystemEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "credit-note-head-over:ci_1",
        db: tx,
      }),
    );
  });

  it("raises the finding once when a further refund finds the invoice credited in full with a head past the invoice's", async () => {
    // ₹11.80 with CGST 0.90 and SGST 0.90; twenty earlier notes of 0.59 carried CGST 0.04 and SGST 0.05 each.
    const { tx, notes, create } = invoiceTx({
      suppliedAt: new Date("2026-10-17T06:00:00Z"),
      taxableValuePaise: 1_000,
      cgstPaise: 90,
      sgstPaise: 90,
      igstPaise: 0,
      totalPaise: 1_180,
    });
    for (let i = 1; i <= 20; i++) {
      notes.push({
        id: `old_${i}`,
        refundId: `rf_old_${i}`,
        disputeId: null,
        isCommercial: false,
        taxableValuePaise: 50,
        cgstPaise: 4,
        sgstPaise: 5,
        igstPaise: 0,
        totalPaise: 59,
      });
    }

    const first = await mint(tx, "rf_a", 59, BEFORE_CUTOFF);
    const second = await mint(tx, "rf_b", 59, BEFORE_CUTOFF);

    expect([first, second]).toEqual([
      { consumerCreditNoteId: null },
      { consumerCreditNoteId: null },
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(recordSystemEventSafe, { deep: true })
        .mock.calls.map(([event]) => event.correlationId ?? null),
    ).toEqual(["credit-note-head-over:ci_1", null, null]);
  });
});
