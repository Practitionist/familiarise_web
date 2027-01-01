/** @jsxImportSource @/lib/pdf/react-runtime */
/**
 * Invoice PDF renderer — B2B (`OrganizationInvoice`) PDFs.
 *
 * `OrgInvoiceDocument` renders `OrganizationInvoice` rows where the
 * tax engine has already split CGST/SGST/IGST into paise columns;
 * it surfaces the IRN block, reverse-charge marker, and billing-cycle
 * window. Wired from
 * `app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf/route.ts`.
 *
 * REACT VERSION (#1468)
 * ─────────────────────────────────────────────────────────────────────────
 * Two React copies meet in this file and they must be the same one.
 * `@react-pdf/renderer@4.5.1` → `@react-pdf/reconciler@2.0.0` ships three
 * reconcilers (reconciler-23 for React ≤18, reconciler-31 for React 19.0/19.1,
 * reconciler-33 for React 19.2+) and dispatches on `React.version`. The
 * renderer is externalised, so that dispatch reads the userland React that
 * Node resolves — 18.3.1 — and reconciler-23 accepts only elements stamped
 * `Symbol.for("react.element")`. Everything else in an App Router route
 * handler compiles against Next's vendored React 19, whose elements are
 * stamped `Symbol.for("react.transitional.element")`, so plain JSX handed the
 * reconciler an object it did not recognise and every statutory PDF answered
 * 500 with React error #31 on the deployed build. The `@jsxImportSource`
 * pragma above puts element creation back on the reconciler's React; see
 * ./react-runtime/jsx-runtime.ts. Note the earlier note in this header — that
 * the version dispatch makes either resolution work — was wrong: it makes
 * either resolution work only when BOTH sides share it.
 */

import { hasTestNumber } from "@/lib/payments/billing/test-documents";
import {
  Document,
  Page,
  View,
  Text,
  StyleSheet,
  renderToBuffer,
} from "@react-pdf/renderer";
import type {
  OrgInvoiceStatus,
  IrpStatus,
  PlaceOfSupplySource,
} from "@prisma/client";
import {
  BODY_FONT,
  StatutoryDocumentFrame,
  statutoryStyles,
  taxTotalLines,
  type StatutorySupplier,
  type StatutoryBuyer,
} from "./statutory-document-frame";
import { SETTLED_BY_CREDIT_NOTE_LABEL } from "@/lib/labels/org-labels";
import { formatInvoiceDate, invoiceDateLabel } from "@/lib/time/invoice-date";
import {
  exportEndorsements,
  EXPORT_PLACE_OF_SUPPLY,
  GST_STANDARD_RATE_PERCENT,
} from "@/lib/compliance/gst";
import {
  numericStateCode,
  STATE_NUMERIC_TO_NAME,
} from "@/lib/compliance/state-codes";

// The Devanagari face used by statutory documents is registered once in
// ./statutory-document-frame. Re-exported here because that is where callers
// have always imported it from.
export { BODY_FONT } from "./statutory-document-frame";

// ============================================================================
// Shared formatting helpers
// ============================================================================

/** Rupees with en-IN digit grouping: every invoice is in INR. */
function formatMoneyIntl(paise: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
  }).format(paise / 100);
}

// ============================================================================
// Org (B2B OrganizationInvoice) — types, styles, document
// ============================================================================

export type OrgInvoiceLineItem = {
  description: string;
  quantity: number;
  unitPrice: number; // in paise
  paymentId?: string | null;
  hsnCode?: string | null;
};

export type OrgInvoicePdfData = {
  invoiceNumber: string;
  status: OrgInvoiceStatus;
  subtotalPaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  /** Credit of earlier invoices that paid part of it; the total and its GST do not change. */
  creditTaken: { invoiceNumber: string; amountPaise: number }[];
  /** Set once it is settled with credit notes on it: those notes and the money that came. */
  credited?: {
    /** The notes settled it and no money came, so it never reads as paid. */
    byCreditNote: boolean;
    receivedPaise: number;
    notes: { creditNoteNumber: string; totalPaise: number }[];
  };
  /** The part of the subtotal billed at 0% beside taxed lines; 0 when one rate covers it all. */
  untaxedPaise: number;
  /** The LUT a zero-rated export was made under, as issued. */
  lutNumber: string | null;
  hsnCode: string;
  placeOfSupply?: string | null;
  gstin?: string | null;
  reverseCharge: boolean;
  issuedAt?: Date | null;
  dueDate: Date;
  paidAt?: Date | null;
  billingCycleStart?: Date | null;
  billingCycleEnd?: Date | null;
  items: OrgInvoiceLineItem[];
  org: {
    name: string;
    gstin?: string | null;
    billingEmail?: string | null;
    /** The buyer's registered address as it stood on the day of issue. */
    address?: string | null;
  };
  supplier: {
    name: string;
    gstin: string;
    address: string;
    email: string;
  };
  irn?: {
    value?: string | null;
    ackNumber?: string | null;
    ackDate?: Date | null;
    irpStatus: IrpStatus;
  };
};

const orgStyles = StyleSheet.create({
  page: {
    padding: 36,
    fontFamily: BODY_FONT,
    fontSize: 10,
    color: "#222",
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderBottom: "1 solid #222",
    paddingBottom: 12,
    marginBottom: 18,
  },
  headerLeft: { flexDirection: "column" },
  headerRight: { flexDirection: "column", alignItems: "flex-end" },
  title: { fontSize: 16, fontWeight: "bold", marginBottom: 4 },
  invoiceNumber: { fontSize: 10, color: "#666" },
  sectionTitle: {
    fontSize: 10,
    fontWeight: "bold",
    marginTop: 14,
    marginBottom: 6,
    textTransform: "uppercase",
    color: "#666",
  },
  parties: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 18,
  },
  party: { width: "48%" },
  partyName: { fontSize: 11, fontWeight: "bold", marginBottom: 2 },
  partyLine: { fontSize: 9, color: "#444", marginBottom: 1 },
  table: { marginTop: 4 },
  tableHeader: {
    flexDirection: "row",
    borderBottom: "1 solid #222",
    paddingBottom: 4,
    marginBottom: 4,
  },
  tableRow: {
    flexDirection: "row",
    paddingVertical: 4,
    borderBottom: "0.5 solid #ddd",
  },
  tcDescription: { width: "46%" },
  tcHsn: { width: "12%", textAlign: "center" },
  tcQty: { width: "8%", textAlign: "right" },
  tcUnit: { width: "16%", textAlign: "right" },
  tcTotal: { width: "18%", textAlign: "right" },
  totalsBox: { alignSelf: "flex-end", width: "55%", marginTop: 14 },
  totalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 2,
  },
  totalLabel: { fontSize: 10, color: "#444" },
  totalValue: { fontSize: 10 },
  grandTotal: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderTop: "1 solid #222",
    marginTop: 6,
    paddingTop: 6,
  },
  grandLabel: { fontSize: 11, fontWeight: "bold" },
  grandValue: { fontSize: 12, fontWeight: "bold" },
  footer: {
    position: "absolute",
    bottom: 24,
    left: 36,
    right: 36,
    borderTop: "0.5 solid #ccc",
    paddingTop: 8,
    fontSize: 8,
    color: "#888",
    textAlign: "center",
  },
  statusBadge: {
    fontSize: 10,
    fontWeight: "bold",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
    marginTop: 4,
  },
  endorsement: { marginTop: 14, fontSize: 9, fontWeight: "bold" },
  irnBlock: {
    marginTop: 16,
    padding: 8,
    border: "0.5 solid #bbb",
    backgroundColor: "#fafafa",
  },
  irnLabel: { fontSize: 8, color: "#666" },
  irnValue: { fontSize: 9, fontFamily: "Courier" },
});

/** Rule 46(n): the place of supply as the state's name with its code, or "Other Country (96)" for an export. */
function placeOfSupplyLabel(code: string): string {
  if (code === EXPORT_PLACE_OF_SUPPLY) return `Other Country (${code})`;
  const numeric = numericStateCode(null, code);
  const name = numeric ? STATE_NUMERIC_TO_NAME[numeric] : undefined;
  return name ? `${name} (${numeric})` : code;
}

function OrgInvoiceDocument({ data }: { data: OrgInvoicePdfData }) {
  const hasTax = data.igstPaise > 0 || data.cgstPaise > 0 || data.sgstPaise > 0;
  const statusColor: Record<OrgInvoiceStatus, string> = {
    DRAFT: "#999",
    ISSUED: "#2563eb",
    PAID: "#16a34a",
    OVERDUE: "#dc2626",
    VOID: "#6b7280",
    CANCELLED: "#6b7280",
    REFUNDED: "#b91c1c",
  };

  return (
    <Document>
      <Page size="A4" style={orgStyles.page}>
        <View style={orgStyles.header}>
          <View style={orgStyles.headerLeft}>
            <Text style={orgStyles.title}>
              {hasTestNumber(data.invoiceNumber)
                ? "TEST INVOICE, NOT A TAX INVOICE"
                : "TAX INVOICE"}
            </Text>
            <Text style={orgStyles.invoiceNumber}>#{data.invoiceNumber}</Text>
            <Text
              style={{
                ...orgStyles.statusBadge,
                color: statusColor[data.status],
                borderWidth: 0.5,
                borderColor: statusColor[data.status],
              }}
            >
              {data.credited?.byCreditNote
                ? SETTLED_BY_CREDIT_NOTE_LABEL.toUpperCase()
                : data.status}
            </Text>
          </View>
          <View style={orgStyles.headerRight}>
            <Text style={orgStyles.partyName}>{data.supplier.name}</Text>
            <Text style={orgStyles.partyLine}>
              GSTIN: {data.supplier.gstin}
            </Text>
            <Text style={orgStyles.partyLine}>{data.supplier.address}</Text>
            <Text style={orgStyles.partyLine}>{data.supplier.email}</Text>
          </View>
        </View>

        <View style={orgStyles.parties}>
          <View style={orgStyles.party}>
            <Text style={orgStyles.sectionTitle}>Bill to</Text>
            <Text style={orgStyles.partyName}>{data.org.name}</Text>
            {data.org.gstin && (
              <Text style={orgStyles.partyLine}>GSTIN: {data.org.gstin}</Text>
            )}
            {data.org.address && (
              <Text style={orgStyles.partyLine}>{data.org.address}</Text>
            )}
            {data.org.billingEmail && (
              <Text style={orgStyles.partyLine}>{data.org.billingEmail}</Text>
            )}
          </View>
          <View style={orgStyles.party}>
            <Text style={orgStyles.sectionTitle}>
              {invoiceDateLabel("Dates")}
            </Text>
            <Text style={orgStyles.partyLine}>
              Issued: {formatInvoiceDate(data.issuedAt)}
            </Text>
            <Text style={orgStyles.partyLine}>
              Due: {formatInvoiceDate(data.dueDate)}
            </Text>
            {data.paidAt && (
              <Text style={orgStyles.partyLine}>
                {data.credited?.byCreditNote ? "Settled" : "Paid"}:{" "}
                {formatInvoiceDate(data.paidAt)}
              </Text>
            )}
            {data.billingCycleStart && data.billingCycleEnd && (
              <Text style={orgStyles.partyLine}>
                Cycle: {formatInvoiceDate(data.billingCycleStart)} —{" "}
                {formatInvoiceDate(data.billingCycleEnd)}
              </Text>
            )}
            {data.placeOfSupply && (
              <Text style={orgStyles.partyLine}>
                Place of supply: {placeOfSupplyLabel(data.placeOfSupply)}
              </Text>
            )}
            <Text style={orgStyles.partyLine}>
              Reverse charge: {data.reverseCharge ? "Yes" : "No"}
            </Text>
          </View>
        </View>

        <Text style={orgStyles.sectionTitle}>Line items</Text>
        <View style={orgStyles.table}>
          <View style={orgStyles.tableHeader}>
            <Text style={orgStyles.tcDescription}>Description</Text>
            <Text style={orgStyles.tcHsn}>HSN/SAC</Text>
            <Text style={orgStyles.tcQty}>Qty</Text>
            <Text style={orgStyles.tcUnit}>Unit price</Text>
            <Text style={orgStyles.tcTotal}>Line total</Text>
          </View>
          {data.items.map((item, idx) => (
            <View key={idx} style={orgStyles.tableRow}>
              <Text style={orgStyles.tcDescription}>{item.description}</Text>
              <Text style={orgStyles.tcHsn}>
                {item.hsnCode ?? data.hsnCode}
              </Text>
              <Text style={orgStyles.tcQty}>{item.quantity}</Text>
              <Text style={orgStyles.tcUnit}>
                {formatMoneyIntl(item.unitPrice)}
              </Text>
              <Text style={orgStyles.tcTotal}>
                {formatMoneyIntl(item.quantity * item.unitPrice)}
              </Text>
            </View>
          ))}
        </View>

        <View style={orgStyles.totalsBox}>
          <View style={orgStyles.totalRow}>
            <Text style={orgStyles.totalLabel}>Subtotal</Text>
            <Text style={orgStyles.totalValue}>
              {formatMoneyIntl(data.subtotalPaise)}
            </Text>
          </View>
          {data.untaxedPaise > 0 && (
            <>
              <View style={orgStyles.totalRow}>
                <Text style={orgStyles.totalLabel}>
                  Value taxed at {GST_STANDARD_RATE_PERCENT}%
                </Text>
                <Text style={orgStyles.totalValue}>
                  {formatMoneyIntl(data.subtotalPaise - data.untaxedPaise)}
                </Text>
              </View>
              <View style={orgStyles.totalRow}>
                <Text style={orgStyles.totalLabel}>Value taxed at 0%</Text>
                <Text style={orgStyles.totalValue}>
                  {formatMoneyIntl(data.untaxedPaise)}
                </Text>
              </View>
            </>
          )}
          {hasTax && data.igstPaise > 0 && (
            <View style={orgStyles.totalRow}>
              <Text style={orgStyles.totalLabel}>
                IGST @ {GST_STANDARD_RATE_PERCENT}%
              </Text>
              <Text style={orgStyles.totalValue}>
                {formatMoneyIntl(data.igstPaise)}
              </Text>
            </View>
          )}
          {hasTax && data.cgstPaise > 0 && (
            <View style={orgStyles.totalRow}>
              <Text style={orgStyles.totalLabel}>
                CGST @ {GST_STANDARD_RATE_PERCENT / 2}%
              </Text>
              <Text style={orgStyles.totalValue}>
                {formatMoneyIntl(data.cgstPaise)}
              </Text>
            </View>
          )}
          {hasTax && data.sgstPaise > 0 && (
            <View style={orgStyles.totalRow}>
              <Text style={orgStyles.totalLabel}>
                SGST @ {GST_STANDARD_RATE_PERCENT / 2}%
              </Text>
              <Text style={orgStyles.totalValue}>
                {formatMoneyIntl(data.sgstPaise)}
              </Text>
            </View>
          )}
          <View style={orgStyles.grandTotal}>
            <Text style={orgStyles.grandLabel}>Total</Text>
            <Text style={orgStyles.grandValue}>
              {formatMoneyIntl(data.totalPaise)}
            </Text>
          </View>
          {data.creditTaken.map((credit) => (
            <View key={credit.invoiceNumber} style={orgStyles.totalRow}>
              <Text style={orgStyles.totalLabel}>
                Credit from earlier invoices ({credit.invoiceNumber})
              </Text>
              <Text style={orgStyles.totalValue}>
                {formatMoneyIntl(-credit.amountPaise)}
              </Text>
            </View>
          ))}
          {data.creditTaken.length > 0 && (
            <View style={orgStyles.totalRow}>
              <Text style={orgStyles.grandLabel}>Total after credit</Text>
              <Text style={orgStyles.grandValue}>
                {formatMoneyIntl(
                  data.creditTaken.reduce(
                    (left, credit) => left - credit.amountPaise,
                    data.totalPaise,
                  ),
                )}
              </Text>
            </View>
          )}
          {data.credited?.notes.map((note) => (
            <View key={note.creditNoteNumber} style={orgStyles.totalRow}>
              <Text style={orgStyles.totalLabel}>
                Credit note {note.creditNoteNumber}
              </Text>
              <Text style={orgStyles.totalValue}>
                {formatMoneyIntl(-note.totalPaise)}
              </Text>
            </View>
          ))}
          {data.credited && (
            <View style={orgStyles.totalRow}>
              <Text style={orgStyles.grandLabel}>Received</Text>
              <Text style={orgStyles.grandValue}>
                {formatMoneyIntl(data.credited.receivedPaise)}
              </Text>
            </View>
          )}
        </View>

        {exportEndorsements({
          placeOfSupply: data.placeOfSupply,
          igstPaise: data.igstPaise,
          lutNumber: data.lutNumber,
        }).map((endorsement) => (
          <Text key={endorsement} style={orgStyles.endorsement}>
            {endorsement}
          </Text>
        ))}
        {data.lutNumber !== null && (
          <Text style={orgStyles.partyLine}>LUT: {data.lutNumber}</Text>
        )}

        {data.irn?.value && (
          <View style={orgStyles.irnBlock}>
            <Text style={orgStyles.irnLabel}>IRN (e-invoice)</Text>
            <Text style={orgStyles.irnValue}>{data.irn.value}</Text>
            {data.irn.ackNumber && (
              <>
                <Text style={{ ...orgStyles.irnLabel, marginTop: 4 }}>
                  Ack number
                </Text>
                <Text style={orgStyles.irnValue}>{data.irn.ackNumber}</Text>
              </>
            )}
            {data.irn.ackDate && (
              <>
                <Text style={{ ...orgStyles.irnLabel, marginTop: 4 }}>
                  {invoiceDateLabel("Ack date")}
                </Text>
                <Text style={orgStyles.irnValue}>
                  {formatInvoiceDate(data.irn.ackDate)}
                </Text>
              </>
            )}
          </View>
        )}

        <View style={orgStyles.footer} fixed>
          <Text>
            System-generated invoice — does not require signature.{" "}
            {data.supplier.name} · {data.supplier.email}
          </Text>
        </View>
      </Page>
    </Document>
  );
}

/** Render an OrganizationInvoice to a Buffer. */
export async function renderOrgInvoicePdf(
  data: OrgInvoicePdfData,
): Promise<Buffer> {
  const buffer = await renderToBuffer(<OrgInvoiceDocument data={data} />);
  return Buffer.from(buffer);
}

// ============================================================================
// Consumer (B2C ConsumerInvoice) — types, styles, document (#1365)
// ============================================================================

export type ConsumerInvoicePdfData = {
  invoiceNumber: string;
  issuedAt: Date;
  supplyDate: Date;
  sacCode: string;
  taxRateBps: number;
  taxableValuePaise: number;
  /** Pre-tax discount (welcome discount or code) taken off the list price; 0 when none. */
  discountPaise?: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  /** What the buyer paid in money; the rest of the total came from referral credits. */
  paidPaise: number;
  placeOfSupply: string | null;
  placeOfSupplySource: PlaceOfSupplySource;
  /** What was supplied. Falls back to a generic consulting-services line when
   *  the booking is gone. */
  description?: string | null;
  supplier: StatutorySupplier;
  buyer: StatutoryBuyer;
};

/** Rule 46 requires the place of supply on the face of the invoice, and an
 *  officer reading a defaulted one deserves to know it was defaulted. */
const SECTION_12_2_B_FOOTNOTE =
  "Place of supply determined under s.12(2)(b) IGST Act (no address of the recipient on record).";

export function ConsumerInvoiceDocument({
  data,
}: {
  readonly data: ConsumerInvoicePdfData;
}) {
  return (
    <Document>
      <Page size="A4" style={statutoryStyles.page}>
        <StatutoryDocumentFrame
          title="TAX INVOICE"
          documentNumber={data.invoiceNumber}
          supplier={data.supplier}
          buyer={data.buyer}
          buyerHeading="Bill to"
          details={[
            {
              label: invoiceDateLabel("Invoice date"),
              value: formatInvoiceDate(data.issuedAt),
            },
            {
              label: invoiceDateLabel("Date of supply"),
              value: formatInvoiceDate(data.supplyDate),
            },
            { label: "Place of supply", value: data.placeOfSupply ?? "—" },
            { label: "Reverse charge", value: "No" },
          ]}
          itemsHeading="Supply"
          codeHeading="SAC"
          items={[
            {
              description:
                data.description ??
                "Consulting services booked on the platform",
              code: data.sacCode,
              amountPaise: data.taxableValuePaise + (data.discountPaise ?? 0),
            },
          ]}
          totals={[
            ...(data.discountPaise
              ? [{ label: "Discount", paise: -data.discountPaise }]
              : []),
            { label: "Taxable value", paise: data.taxableValuePaise },
            ...taxTotalLines(data),
          ]}
          grandTotalLabel="Total"
          grandTotalPaise={data.totalPaise}
          settlement={
            data.paidPaise < data.totalPaise
              ? [
                  {
                    label: "Paid with referral credits",
                    paise: data.totalPaise - data.paidPaise,
                  },
                  { label: "Paid by you", paise: data.paidPaise },
                ]
              : []
          }
          footnote={
            data.placeOfSupplySource === "SUPPLIER_DEFAULT_12_2_B"
              ? SECTION_12_2_B_FOOTNOTE
              : null
          }
          footer={`System-generated tax invoice — does not require a signature per Notification No. 61/2020-Central Tax. ${data.supplier.name} · GSTIN ${data.supplier.gstin}`}
        />
      </Page>
    </Document>
  );
}

/** Render a ConsumerInvoice to a Buffer. */
export async function renderConsumerInvoicePdf(
  data: ConsumerInvoicePdfData,
): Promise<Buffer> {
  const buffer = await renderToBuffer(<ConsumerInvoiceDocument data={data} />);
  return Buffer.from(buffer);
}
