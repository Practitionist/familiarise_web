"use client";

import { useState } from "react";

import { CheckDialog } from "@/components/dashboard/backoffice/system-health/JobDialogs";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { JobLine } from "@/lib/backoffice/job-health";
import { ledgerCheck } from "@/lib/backoffice/ledger-check";
import { OperatorTime } from "@/lib/time/operator-time";

import { useReconcileOverview } from "./system-health-queries";

/** Whether our books matched at the last full check, and the step that checks them again. */
export function MoneyCheckPanel({ line }: Readonly<{ line: JobLine }>) {
  const [checking, setChecking] = useState(false);
  const { data, isError } = useReconcileOverview();
  const report = data?.ledgerReport ?? null;
  const ledger = ledgerCheck(report);

  let title = "No full check yet";
  if (ledger) title = ledger.verdict;
  else if (isError) title = "The last check could not be read";
  else if (!data) title = "Reading the last check…";

  return (
    <Panel title="Money check">
      <PanelRows>
        <ListRow
          roomy
          title={title}
          detail={
            report ? (
              <>
                Last check <OperatorTime value={report.runAt} />. It compares
                every total in our books with the payments behind it.
              </>
            ) : (
              "It compares every total in our books with the payments behind it."
            )
          }
          meta={ledger && <StatusBadge {...ledger.badge} />}
          actions={
            <Button variant="outline" onClick={() => setChecking(true)}>
              {ledger?.action ?? "Check now"}
            </Button>
          }
        />
      </PanelRows>
      {checking && (
        <CheckDialog
          line={line}
          label={ledger?.action ?? "Check now"}
          onClose={() => setChecking(false)}
        />
      )}
    </Panel>
  );
}
