import Link from "next/link";

import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type {
  ConsumerInvoiceListItem,
  CreditNoteRef,
  OrgInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import {
  consumerInvoiceStatus,
  orgInvoiceStatus,
} from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface ConsumerInvoiceColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
}

export interface OrgInvoiceColumnsInput {
  basePath: string;
  canOpenOrganizations: boolean;
}

/** The amounts both kinds of invoice state. */
type StatedAmounts = Pick<
  ConsumerInvoiceListItem,
  | "taxableValuePaise"
  | "cgstPaise"
  | "sgstPaise"
  | "igstPaise"
  | "totalPaise"
  | "currency"
>;

const AMOUNT_CLASS = "whitespace-nowrap tabular-nums";

/** One column per stored amount; nothing here adds or derives a figure. */
function amountColumns<Row extends StatedAmounts>(): ResponsiveColumn<Row>[] {
  const money = (paise: number, row: Row) =>
    formatCurrencyAmount(paise, row.currency);
  return [
    {
      key: "taxable",
      header: "Taxable value",
      className: AMOUNT_CLASS,
      cell: (row) => money(row.taxableValuePaise, row),
    },
    {
      key: "cgst",
      header: "CGST",
      className: AMOUNT_CLASS,
      cell: (row) => money(row.cgstPaise, row),
    },
    {
      key: "sgst",
      header: "SGST",
      className: AMOUNT_CLASS,
      cell: (row) => money(row.sgstPaise, row),
    },
    {
      key: "igst",
      header: "IGST",
      className: AMOUNT_CLASS,
      cell: (row) => money(row.igstPaise, row),
    },
    {
      key: "total",
      header: "Total",
      className: `${AMOUNT_CLASS} font-medium`,
      cell: (row) => money(row.totalPaise, row),
    },
  ];
}

function PdfLink({
  href,
  invoiceNumber,
}: Readonly<{ href: string | null; invoiceNumber: string }>) {
  if (!href) return <span className="text-muted-foreground">—</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Download PDF for ${invoiceNumber}`}
      className="text-sm underline-offset-4 hover:underline"
    >
      PDF
    </a>
  );
}

const TAX_REVERSED_NOTE = "Tax reversed under section 34 of the CGST Act";
const NO_TAX_REVERSED_NOTE =
  "Raised after the tax-reversal cutoff, so no tax was reversed";

function CreditNoteNumber({ note }: Readonly<{ note: CreditNoteRef }>) {
  return (
    <span
      className="font-mono"
      title={note.commercial ? NO_TAX_REVERSED_NOTE : TAX_REVERSED_NOTE}
    >
      {note.number}
    </span>
  );
}

/** Names the credit notes raised against the invoice, oldest first. */
function ReversedBy({ notes }: Readonly<{ notes: readonly CreditNoteRef[] }>) {
  if (notes.length === 0) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Reversed by credit {notes.length === 1 ? "note" : "notes"}{" "}
      {notes.map((note, at) => (
        <span key={note.number}>
          {at > 0 && ", "}
          <CreditNoteNumber note={note} />
        </span>
      ))}
    </p>
  );
}

function ConsumerStatusCell({
  invoice,
}: Readonly<{ invoice: ConsumerInvoiceListItem }>) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge {...consumerInvoiceStatus(invoice.status)} />
      <ReversedBy notes={invoice.creditNotes} />
    </div>
  );
}

function ConsumerBuyerCell({
  invoice,
  basePath,
  canOpenUsers,
}: Readonly<
  { invoice: ConsumerInvoiceListItem } & ConsumerInvoiceColumnsInput
>) {
  return (
    <div className="min-w-0 space-y-1">
      <PersonLink
        person={invoice.buyer}
        basePath={basePath}
        canOpenUsers={canOpenUsers}
      />
      {invoice.booking && (
        <BookingCell booking={invoice.booking} basePath={basePath} />
      )}
    </div>
  );
}

/** Learner invoices; the row itself opens the payment the invoice bills. */
export function consumerInvoiceColumns(
  input: ConsumerInvoiceColumnsInput,
): ResponsiveColumn<ConsumerInvoiceListItem>[] {
  return [
    {
      key: "number",
      header: "Number",
      primary: true,
      className: "whitespace-nowrap font-mono",
      cell: (invoice) => invoice.invoiceNumber,
    },
    {
      key: "date",
      header: "Date",
      className: "whitespace-nowrap",
      cell: (invoice) => <OperatorTime value={invoice.issuedAt} kind="date" />,
    },
    {
      key: "buyer",
      header: "Buyer",
      className: "max-w-[14rem]",
      cell: (invoice) => <ConsumerBuyerCell invoice={invoice} {...input} />,
    },
    ...amountColumns<ConsumerInvoiceListItem>(),
    {
      key: "status",
      header: "Status",
      cell: (invoice) => <ConsumerStatusCell invoice={invoice} />,
    },
    {
      key: "pdf",
      header: "PDF",
      cell: (invoice) => (
        <PdfLink href={invoice.pdfUrl} invoiceNumber={invoice.invoiceNumber} />
      ),
    },
  ];
}

/** The issue date; a draft has none, so it shows when it was created. */
function OrgDateCell({ invoice }: Readonly<{ invoice: OrgInvoiceListItem }>) {
  if (invoice.issuedAt) {
    return <OperatorTime value={invoice.issuedAt} kind="date" />;
  }
  return (
    <div>
      <OperatorTime value={invoice.createdAt} kind="date" />
      <p className="text-xs text-muted-foreground">Created, not issued</p>
    </div>
  );
}

function OrgBuyerCell({
  invoice,
  basePath,
  canOpenOrganizations,
}: Readonly<{ invoice: OrgInvoiceListItem } & OrgInvoiceColumnsInput>) {
  const { organization, gstin } = invoice;
  return (
    <div className="min-w-0 space-y-1">
      {canOpenOrganizations ? (
        <Link
          href={`${basePath}/organizations/${encodeURIComponent(organization.id)}`}
          className="block font-medium text-foreground underline-offset-4 [overflow-wrap:anywhere] hover:underline"
        >
          {organization.name}
        </Link>
      ) : (
        <p className="font-medium text-foreground [overflow-wrap:anywhere]">
          {organization.name}
        </p>
      )}
      {gstin ? (
        <CopyId value={gstin} label="GSTIN" />
      ) : (
        <p className="text-xs text-muted-foreground">No GSTIN</p>
      )}
    </div>
  );
}

/** The statuses in which the buyer owes the invoice: raised and not yet settled, voided or refunded. */
const OWED_STATUSES: ReadonlySet<OrgInvoiceListItem["status"]> = new Set([
  "ISSUED",
  "OVERDUE",
]);

/** What the invoice still owes; a dash when nothing is owed or the invoice is not one a buyer owes. */
function OutstandingCell({
  invoice,
}: Readonly<{ invoice: OrgInvoiceListItem }>) {
  if (!OWED_STATUSES.has(invoice.status) || invoice.outstandingPaise <= 0) {
    return <span className="text-muted-foreground">—</span>;
  }
  return formatCurrencyAmount(invoice.outstandingPaise, invoice.currency);
}

function OrgStatusCell({ invoice }: Readonly<{ invoice: OrgInvoiceListItem }>) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge {...orgInvoiceStatus(invoice.status)} />
      <p className="whitespace-nowrap text-xs text-muted-foreground">
        Due <OperatorTime value={invoice.dueDate} kind="date" />
      </p>
      {invoice.paidAt && (
        <p className="whitespace-nowrap text-xs text-muted-foreground">
          Paid <OperatorTime value={invoice.paidAt} kind="date" />
        </p>
      )}
    </div>
  );
}

/** Organisation invoices; an invoice has no page of its own, so the buyer links to the organisation. */
export function orgInvoiceColumns(
  input: OrgInvoiceColumnsInput,
): ResponsiveColumn<OrgInvoiceListItem>[] {
  return [
    {
      key: "number",
      header: "Number",
      primary: true,
      className: "whitespace-nowrap font-mono",
      cell: (invoice) => invoice.invoiceNumber,
    },
    {
      key: "date",
      header: "Date",
      className: "whitespace-nowrap",
      cell: (invoice) => <OrgDateCell invoice={invoice} />,
    },
    {
      key: "buyer",
      header: "Buyer",
      className: "max-w-[14rem]",
      cell: (invoice) => <OrgBuyerCell invoice={invoice} {...input} />,
    },
    ...amountColumns<OrgInvoiceListItem>(),
    {
      key: "outstanding",
      header: "Outstanding",
      className: AMOUNT_CLASS,
      cell: (invoice) => <OutstandingCell invoice={invoice} />,
    },
    {
      key: "status",
      header: "Status",
      cell: (invoice) => <OrgStatusCell invoice={invoice} />,
    },
    {
      key: "pdf",
      header: "PDF",
      cell: (invoice) => (
        <PdfLink href={invoice.pdfUrl} invoiceNumber={invoice.invoiceNumber} />
      ),
    },
  ];
}
