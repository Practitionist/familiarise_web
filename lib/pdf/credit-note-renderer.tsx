/** @jsxImportSource @/lib/pdf/react-runtime */
/**
 * Credit-note PDF renderer — CGST s.34 `CreditNote` documents (#1230).
 *
 * A refund without a credit note is a GST defect: output tax was reversed
 * internally while the buyer held an invoice that still stands. The minting
 * side (mintRefundCreditNote) has been live since #778 §D; this renders the
 * document so the buyer actually receives it, mirroring
 * invoice-renderer.tsx. Kept self-contained rather than importing shared
 * helpers from the invoice renderer so each PDF surface stays a leaf module.
 *
 * Rule 46 fields for a credit note: "Tax Credit Note" title, supplier and
 * recipient identification, the consecutive number (≤16 chars, Rule 53),
 * date, the ORIGINAL invoice reference required by s.34(1), taxable value,
 * tax split, and rate of tax.
 */

import {
  Document,
  Page,
  View,
  Text,
  StyleSheet,
  renderToBuffer,
} from "@react-pdf/renderer";
import type { Currency } from "@prisma/client";
// #1365 — the consumer documents share their page furniture, their Devanagari
// registration and their formatting with the consumer tax invoice.
import {
  BODY_FONT,
  StatutoryDocumentFrame,
  statutoryStyles,
  taxTotalLines,
  type StatutorySupplier,
  type StatutoryBuyer,
} from "./statutory-document-frame";
import { formatInvoiceDate, invoiceDateLabel } from "@/lib/time/invoice-date";
import { GST_STANDARD_RATE_PERCENT } from "@/lib/compliance/gst";

export type CreditNotePdfData = {
  creditNoteNumber: string;
  issuedAt?: Date | null;
  reason?: string | null;
  displayCurrency: Currency;
  subtotalPaise: number;
  /** The part of the subtotal reversed at 0% beside taxed value; 0 when one rate covers it all. */
  untaxedPaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  /** Original invoice linkage — s.34(1)(a) requires the reference. */
  originalInvoiceNumber?: string | null;
  originalInvoiceDate?: Date | null;
  org: {
    name: string;
    gstin?: string | null;
    billingEmail?: string | null;
    address?: string | null;
  };
  supplier: {
    name: string;
    gstin: string;
    address: string;
    email: string;
  };
};

function formatMoney(paise: number, currency: Currency): string {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(paise / 100);
}

const styles = StyleSheet.create({
  page: { padding: 36, fontFamily: BODY_FONT, fontSize: 10, color: "#222" },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderBottom: "1 solid #222",
    paddingBottom: 12,
    marginBottom: 14,
  },
  title: { fontSize: 15, fontWeight: "bold" },
  subtitle: { fontSize: 9, color: "#555", marginTop: 3 },
  kv: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 3,
  },
  k: { color: "#666" },
  v: { fontWeight: "bold" },
  sectionTitle: {
    fontSize: 9,
    fontWeight: "bold",
    color: "#555",
    marginTop: 14,
    marginBottom: 4,
  },
  box: { border: "1 solid #ddd", padding: 10 },
  tableHeader: {
    flexDirection: "row",
    backgroundColor: "#f3f3f3",
    padding: 6,
    fontWeight: "bold",
  },
  row: { flexDirection: "row", padding: 6, borderBottom: "0.5 solid #eee" },
  colDesc: { flex: 2 },
  colNum: { flex: 1, textAlign: "right" },
  totalsRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginTop: 10,
  },
  totalsBox: { width: 220 },
  totalLine: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 3,
  },
  grandTotal: { fontSize: 11, fontWeight: "bold", marginTop: 4 },
  footer: {
    marginTop: 22,
    fontSize: 8,
    color: "#777",
    borderTop: "0.5 solid #ddd",
    paddingTop: 8,
  },
});

function Kv({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <View style={styles.kv}>
      <Text style={styles.k}>{label}</Text>
      <Text style={styles.v}>{value}</Text>
    </View>
  );
}

export function OrgCreditNoteDocument({
  data,
}: {
  readonly data: CreditNotePdfData;
}) {
  // Rule 53(1A)(h): each reversed head carries the ORIGINAL supply's rate. Every
  // organisation invoice is issued at the standard rate, so a ratio of the note's
  // own rounded amounts (18 paise over 101) is never printed.
  const fullRate = GST_STANDARD_RATE_PERCENT;
  const halfRate = GST_STANDARD_RATE_PERCENT / 2;

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <View style={styles.headerRow}>
          <View>
            <Text style={styles.title}>Tax Credit Note</Text>
            <Text style={styles.subtitle}>
              Issued under Section 34 of the CGST Act, 2017
              {data.reason ? ` — ${data.reason}` : ""}
            </Text>
          </View>
          <View style={{ alignItems: "flex-end" }}>
            <Text style={{ fontWeight: "bold" }}>{data.creditNoteNumber}</Text>
            <Text>
              {invoiceDateLabel("Date")}: {formatInvoiceDate(data.issuedAt)}
            </Text>
          </View>
        </View>

        <View style={styles.box}>
          <Text style={styles.sectionTitle}>Supplier</Text>
          <Text>{data.supplier.name}</Text>
          <Text>GSTIN: {data.supplier.gstin}</Text>
          <Text>{data.supplier.address}</Text>
          <Text>{data.supplier.email}</Text>
          <Text style={styles.sectionTitle}>Recipient</Text>
          <Text>{data.org.name}</Text>
          {data.org.gstin ? <Text>GSTIN: {data.org.gstin}</Text> : null}
          {data.org.address ? <Text>{data.org.address}</Text> : null}
          {data.org.billingEmail ? <Text>{data.org.billingEmail}</Text> : null}
        </View>

        <Text style={styles.sectionTitle}>
          Original document reference — Sec 34(1)
        </Text>
        <View style={styles.box}>
          <Kv
            label="Invoice number"
            value={data.originalInvoiceNumber ?? "B2C / unregistered supply"}
          />
          <Kv
            label={invoiceDateLabel("Invoice date")}
            value={formatInvoiceDate(data.originalInvoiceDate)}
          />
        </View>

        <Text style={styles.sectionTitle}>Adjustment</Text>
        <View>
          <View style={styles.tableHeader}>
            <Text style={styles.colDesc}>Description</Text>
            <Text style={styles.colNum}>Amount</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.colDesc}>Taxable value reduced</Text>
            <Text style={styles.colNum}>
              {formatMoney(data.subtotalPaise, data.displayCurrency)}
            </Text>
          </View>
          {data.untaxedPaise > 0 && (
            <>
              <View style={styles.row}>
                <Text style={styles.colDesc}>
                  of which taxed at {fullRate}%
                </Text>
                <Text style={styles.colNum}>
                  {formatMoney(
                    data.subtotalPaise - data.untaxedPaise,
                    data.displayCurrency,
                  )}
                </Text>
              </View>
              <View style={styles.row}>
                <Text style={styles.colDesc}>of which taxed at 0%</Text>
                <Text style={styles.colNum}>
                  {formatMoney(data.untaxedPaise, data.displayCurrency)}
                </Text>
              </View>
            </>
          )}
          {data.igstPaise > 0 && (
            <View style={styles.row}>
              <Text style={styles.colDesc}>IGST reversed @ {fullRate}%</Text>
              <Text style={styles.colNum}>
                {formatMoney(data.igstPaise, data.displayCurrency)}
              </Text>
            </View>
          )}
          {data.cgstPaise > 0 && (
            <View style={styles.row}>
              <Text style={styles.colDesc}>CGST reversed @ {halfRate}%</Text>
              <Text style={styles.colNum}>
                {formatMoney(data.cgstPaise, data.displayCurrency)}
              </Text>
            </View>
          )}
          {data.sgstPaise > 0 && (
            <View style={styles.row}>
              <Text style={styles.colDesc}>SGST reversed @ {halfRate}%</Text>
              <Text style={styles.colNum}>
                {formatMoney(data.sgstPaise, data.displayCurrency)}
              </Text>
            </View>
          )}
        </View>

        <View style={styles.totalsRow}>
          <View style={styles.totalsBox}>
            <View style={styles.totalLine}>
              <Text>Total credit to recipient</Text>
              <Text style={styles.grandTotal}>
                {formatMoney(data.totalPaise, data.displayCurrency)}
              </Text>
            </View>
          </View>
        </View>

        <Text style={styles.footer}>
          System-generated credit note — does not require a signature per
          Notification No. 61/2020-Central Tax. This document reduces the
          supplier&apos;s output tax liability corresponding to the referenced
          invoice; the recipient must reduce input tax credit accordingly.
        </Text>
      </Page>
    </Document>
  );
}

export async function renderOrgCreditNotePdf(
  data: CreditNotePdfData,
): Promise<Buffer> {
  return await renderToBuffer(<OrgCreditNoteDocument data={data} />);
}

// ============================================================================
// Consumer (B2C ConsumerCreditNote) — #1365
// ============================================================================

export type ConsumerCreditNotePdfData = {
  creditNoteNumber: string;
  issuedAt: Date;
  reason?: string | null;
  currency: Currency;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  /** s.34(1) requires the credit note to reference the invoice it adjusts. */
  originalInvoiceNumber: string;
  originalInvoiceDate: Date;
  placeOfSupply: string | null;
  sacCode: string;
  /** The ORIGINAL invoice's rate. Rule 46 read with s.34 requires the note to
   *  state the rate of the tax it reverses, and a credit note may never move a
   *  supply to a different rate. */
  taxRateBps: number;
  supplier: StatutorySupplier;
  buyer: StatutoryBuyer;
};

export function ConsumerCreditNoteDocument({
  data,
}: {
  readonly data: ConsumerCreditNotePdfData;
}) {
  return (
    <Document>
      <Page size="A4" style={statutoryStyles.page}>
        <StatutoryDocumentFrame
          title="TAX CREDIT NOTE"
          subtitle={`Issued under Section 34 of the CGST Act, 2017${
            data.reason ? ` — ${data.reason}` : ""
          }`}
          documentNumber={data.creditNoteNumber}
          currency={data.currency}
          supplier={data.supplier}
          buyer={data.buyer}
          buyerHeading="Recipient"
          details={[
            {
              label: invoiceDateLabel("Credit note date"),
              value: formatInvoiceDate(data.issuedAt),
            },
            // s.34(1)(a) — the original document must be identified on the note.
            { label: "Original invoice", value: data.originalInvoiceNumber },
            {
              label: invoiceDateLabel("Invoice date"),
              value: formatInvoiceDate(data.originalInvoiceDate),
            },
            { label: "Place of supply", value: data.placeOfSupply ?? "—" },
          ]}
          itemsHeading="Adjustment"
          codeHeading="SAC"
          items={[
            {
              description: "Taxable value reduced",
              code: data.sacCode,
              amountPaise: data.taxableValuePaise,
            },
          ]}
          totals={[
            { label: "Taxable value reduced", paise: data.taxableValuePaise },
            ...taxTotalLines(data).map((line) => ({
              ...line,
              label: `${line.label} reversed`,
            })),
          ]}
          grandTotalLabel="Total credit to recipient"
          grandTotalPaise={data.totalPaise}
          footer="System-generated credit note — does not require a signature per Notification No. 61/2020-Central Tax. This document reduces the supplier's output tax liability corresponding to the referenced invoice."
        />
      </Page>
    </Document>
  );
}

export async function renderConsumerCreditNotePdf(
  data: ConsumerCreditNotePdfData,
): Promise<Buffer> {
  const buffer = await renderToBuffer(
    <ConsumerCreditNoteDocument data={data} />,
  );
  return Buffer.from(buffer);
}
