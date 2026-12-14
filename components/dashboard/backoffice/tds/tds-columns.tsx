import Link from "next/link";

import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import {
  DEDUCTEE_KIND_LABEL,
  maskedPan,
  tdsFilingLabel,
} from "@/lib/backoffice/tds-display";
import type { TdsQuarterRow } from "@/lib/backoffice/tds-schemas";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface TdsColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
  canOpenOrganizations: boolean;
}

const NONE = <span className="text-muted-foreground">—</span>;
const AMOUNT_CLASS = "whitespace-nowrap tabular-nums";

function OrganizationName({
  row,
  basePath,
  canOpenOrganizations,
}: Readonly<{ row: TdsQuarterRow } & TdsColumnsInput>) {
  const name = row.name ?? "Unnamed organisation";
  if (!canOpenOrganizations || !row.organizationId) {
    return <p className="font-medium text-foreground">{name}</p>;
  }
  return (
    <Link
      href={`${basePath}/organizations/${encodeURIComponent(row.organizationId)}`}
      className="block font-medium text-foreground underline-offset-4 hover:underline"
    >
      {name}
    </Link>
  );
}

function DeducteeCell(
  props: Readonly<{ row: TdsQuarterRow } & TdsColumnsInput>,
) {
  const { row, basePath, canOpenUsers } = props;
  return (
    <div className="min-w-0">
      {row.kind === "EXPERT" ? (
        <PersonLink
          person={{ id: row.userId, name: row.name, email: row.email }}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ) : (
        <OrganizationName {...props} />
      )}
      <p className="text-xs text-muted-foreground">
        {DEDUCTEE_KIND_LABEL[row.kind]}
      </p>
    </div>
  );
}

/** The masked PAN and, for an expert, whether it was verified. */
function PanCell({ row }: Readonly<{ row: TdsQuarterRow }>) {
  const pan = maskedPan(row.panLast4);
  if (!pan) return <StatusBadge label="No PAN on file" tone="caution" />;
  return (
    <div className="flex flex-col items-start gap-1">
      <span className="font-mono text-xs">{pan}</span>
      {row.isPanVerified === true && (
        <StatusBadge label="Verified" tone="success" />
      )}
      {row.isPanVerified === false && (
        <StatusBadge label="Not verified" tone="neutral" />
      )}
    </div>
  );
}

function ReferenceList({ values }: Readonly<{ values: readonly string[] }>) {
  if (values.length === 0) return NONE;
  return (
    <ul className="space-y-0.5 font-mono text-xs">
      {values.map((value) => (
        <li key={value}>{value}</li>
      ))}
    </ul>
  );
}

function FilingCell({ row }: Readonly<{ row: TdsQuarterRow }>) {
  return (
    <StatusBadge
      label={tdsFilingLabel(row)}
      tone={row.unfiledCount === 0 ? "success" : "warning"}
    />
  );
}

/** One row per deductee for the quarter; every figure is as the route sends it. */
export function tdsQuarterColumns(
  input: TdsColumnsInput,
): ResponsiveColumn<TdsQuarterRow>[] {
  return [
    {
      key: "deductee",
      header: "Deductee",
      primary: true,
      className: "max-w-[14rem]",
      cell: (row) => <DeducteeCell row={row} {...input} />,
    },
    {
      key: "pan",
      header: "PAN",
      cell: (row) => <PanCell row={row} />,
    },
    {
      key: "section",
      header: "Section",
      className: "whitespace-nowrap",
      cell: (row) => (row.sections.length > 0 ? row.sections.join(", ") : NONE),
    },
    {
      key: "gross",
      header: "Gross credited",
      className: AMOUNT_CLASS,
      cell: (row) => formatCurrencyAmount(row.creditedPaise, "INR"),
    },
    {
      key: "tds",
      header: "TDS withheld",
      className: `${AMOUNT_CLASS} font-medium`,
      cell: (row) => formatCurrencyAmount(row.tdsPaise, "INR"),
    },
    {
      key: "challan",
      header: "Challan",
      cell: (row) => <ReferenceList values={row.challans} />,
    },
    {
      key: "certificate",
      header: "Certificate",
      cell: (row) => <ReferenceList values={row.certificates} />,
    },
    {
      key: "filing",
      header: "Filing",
      cell: (row) => <FilingCell row={row} />,
    },
  ];
}
