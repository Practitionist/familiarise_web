"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  frozenPayeesSchema,
  nameChecksSchema,
  validationReadSchema,
  validationWaitsSchema,
  type FrozenPayee,
  type NameCheckAccount,
  type ValidationWait,
} from "@/schemas/backoffice/payout-accounts";

import { FROZEN_KEY, UnfreezeDialog } from "./UnfreezeDialog";

const NAME_CHECKS = "/api/admin/payout-accounts/name-checks";
const UNFREEZE = "/api/admin/payout-accounts/unfreeze";
const WAITS = "/api/admin/payout-accounts/validation-waits";
const WAITS_KEY = ["payout-validation-waits"] as const;
const NAMES_KEY = ["payout-name-checks"] as const;
const PAGE_SIZE = 20;

/** The accounts whose holder name waits for a person, one page of them; the tab's count reads the first. */
export function useNameChecks(page = 1) {
  return useQuery({
    queryKey: [...NAMES_KEY, page],
    queryFn: async () =>
      readListBody(
        await fetch(`${NAME_CHECKS}?page=${page}&limit=${PAGE_SIZE}`),
        nameChecksSchema,
        "The bank accounts could not be loaded",
      ),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

const accountOf = (a: NameCheckAccount): string => {
  if (a.upiId) return a.upiId;
  const bank = a.bankName ?? "Bank not recorded";
  return a.accountNumberLast4
    ? `${bank}, ends in ${a.accountNumberLast4}`
    : bank;
};

/** What the expert has given us to show the account is theirs. */
function proofOf(a: NameCheckAccount): string {
  const parts = [
    a.rupeeProven && "sent ₹1 from it",
    a.documents.length > 0 &&
      (a.documents.length === 1
        ? "sent a file"
        : `sent ${a.documents.length} files`),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" and ") : "nothing sent yet";
}

function closenessOf(a: NameCheckAccount): string {
  if (!a.bankRegisteredName) return "The bank didn’t share a name";
  if (a.nameMatchScore === null) return "Not compared";
  return `${a.nameMatchScore} out of 100`;
}

const DOCUMENT_TYPES = [
  { value: "CANCELLED_CHEQUE", label: "A cancelled cheque" },
  { value: "BANK_STATEMENT", label: "A bank statement" },
] as const;
type DocumentType = (typeof DOCUMENT_TYPES)[number]["value"];
type Decision = "APPROVE" | "REFUSE";

/** Whether the account is the expert's own. A yes needs either their ₹1 with a close name, or a file they sent. */
function NameDecisionDialog({
  account,
  onClose,
}: Readonly<{ account: NameCheckAccount; onClose: () => void }>) {
  const id = useId();
  const door = useDoor([NAMES_KEY]);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [documentId, setDocumentId] = useState(
    account.documents.length === 1 ? account.documents[0].id : "",
  );
  const [documentType, setDocumentType] = useState<DocumentType | "">("");
  const name = account.expertName ?? "this expert";
  const needsFile = !account.provenClose;
  const canApprove =
    account.panConfirmed && (!needsFile || account.documents.length > 0);
  const fileReady = documentId
    ? documentType !== ""
    : !needsFile && documentType === "";
  let yesDetail = "Payouts can go to this account from now on.";
  if (!account.panConfirmed)
    yesDetail =
      "Not yet: their PAN isn’t confirmed, so there is no name to compare with.";
  else if (!canApprove)
    yesDetail =
      "Not yet: they need to send a cancelled cheque or a bank statement in the case opened for this account.";

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Is this ${name}’s own account?`}
      description="We only pay an expert into an account in their own name."
      confirmLabel={
        decision === "REFUSE" ? "No, refuse it" : "Yes, it’s theirs"
      }
      tone={decision === "REFUSE" ? "destructive" : "default"}
      canConfirm={
        decision === "REFUSE" ||
        (decision === "APPROVE" && canApprove && fileReady)
      }
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        if (!decision) return;
        await door(
          NAME_CHECKS,
          {
            payoutAccountId: account.id,
            decision,
            reviewedEvidenceVersion: account.evidenceVersion,
            reason,
            ...(decision === "APPROVE" && documentId
              ? { documentId, documentType }
              : {}),
          },
          decision === "APPROVE"
            ? `${name} can be paid into this account`
            : "Account refused",
        );
      }}
    >
      <Facts
        items={[
          ["Name at the bank", account.bankRegisteredName ?? "Not shared"],
          [
            "Name on their PAN",
            account.panHolderName ?? "Not given",
            account.panConfirmed ? undefined : "The PAN isn’t confirmed yet",
          ],
          ["How close the names are", closenessOf(account)],
          ["Account", accountOf(account)],
          ["Sent ₹1 from it", account.rupeeProven ? "Yes" : "No"],
          [
            "Files they sent",
            account.documents.length === 0 ? (
              "None"
            ) : (
              <span className="flex flex-col items-end gap-1">
                {account.documents.map((file) => (
                  <a
                    key={file.id}
                    href={`/api/support/attachments/${file.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline underline-offset-4 [overflow-wrap:anywhere]"
                  >
                    {file.originalName}
                  </a>
                ))}
              </span>
            ),
          ],
          account.nameDecisionReason !== null && [
            "Refused before because",
            account.nameDecisionReason,
          ],
        ]}
      />
      <Choice<Decision>
        hideLegend
        legend="Your decision"
        value={decision}
        onChange={setDecision}
        options={[
          {
            value: "APPROVE",
            title: "Yes, it’s theirs",
            detail: yesDetail,
            extra: canApprove && account.documents.length > 0 && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-file`}>The file that shows it</Label>
                  <Select value={documentId} onValueChange={setDocumentId}>
                    <SelectTrigger id={`${id}-file`} className="min-h-10">
                      <SelectValue placeholder="Choose a file" />
                    </SelectTrigger>
                    <SelectContent>
                      {account.documents.map((file) => (
                        <SelectItem key={file.id} value={file.id}>
                          {file.originalName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-type`}>What is it?</Label>
                  <Select
                    value={documentType}
                    onValueChange={(value) =>
                      setDocumentType(
                        DOCUMENT_TYPES.find((t) => t.value === value)?.value ??
                          "",
                      )
                    }
                  >
                    <SelectTrigger id={`${id}-type`} className="min-h-10">
                      <SelectValue placeholder="Choose" />
                    </SelectTrigger>
                    <SelectContent>
                      {DOCUMENT_TYPES.map((type) => (
                        <SelectItem key={type.value} value={type.value}>
                          {type.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ),
          },
          {
            value: "REFUSE",
            title: "No, or we can’t tell",
            detail: `Nothing is paid into it. ${name} is asked for an account in their own name, or for a cheque or statement.`,
          },
        ]}
      />
    </ConfirmDialog>
  );
}

const frozenBecause = (p: FrozenPayee) =>
  p.returnedPaise !== null ? (
    <>
      The bank sent back {rupees(p.returnedPaise)} on{" "}
      <OperatorTime value={p.returnedAt} kind="date" />
    </>
  ) : (
    "They told us a change to their bank account wasn’t them"
  );

const accountText = (p: FrozenPayee): string | null =>
  [p.bankName, p.last4 && `ends in ${p.last4}`].filter(Boolean).join(", ") ||
  null;

function FrozenPayees() {
  const { basePath } = useBackofficeCapability();
  const [lifting, setLifting] = useState<FrozenPayee | null>(null);
  const query = useQuery({
    queryKey: FROZEN_KEY,
    queryFn: async () =>
      readListBody(
        await fetch(UNFREEZE),
        frozenPayeesSchema,
        "The frozen payouts could not be loaded",
      ),
    staleTime: 30_000,
  });
  const payees = query.data?.payees ?? [];
  return (
    <>
      <ListPanel
        title="Payouts frozen until someone checks"
        loading={query.isPending}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="The frozen payouts could not be loaded"
        isEmpty={payees.length === 0}
        empty={
          <EmptyState
            title="Nobody’s payouts are frozen"
            description="Someone shows here when they say a bank change wasn’t them, or when the bank sends a payout back."
          />
        }
      >
        {payees.map((payee) => (
          <ListRow
            roomy
            key={`${payee.payee}-${payee.payeeId}`}
            href={
              payee.payee === "ORG"
                ? `${basePath}/organizations/${payee.payeeId}`
                : `${basePath}/users/${payee.userId}`
            }
            title={payee.name ?? "Removed user"}
            detail={
              <>
                {frozenBecause(payee)} · frozen{" "}
                <OperatorTime value={payee.frozenAt} kind="date" />
              </>
            }
            actions={
              <Button variant="outline" onClick={() => setLifting(payee)}>
                Unfreeze
              </Button>
            }
          />
        ))}
      </ListPanel>
      {lifting && (
        <UnfreezeDialog
          payee={lifting.payee}
          payeeId={lifting.payeeId}
          name={lifting.name ?? "this payee"}
          account={accountText(lifting)}
          facts={[
            ["Frozen", <OperatorTime key="at" value={lifting.frozenAt} />],
            ["Why", frozenBecause(lifting)],
            ["Pays into", accountText(lifting) ?? "Not recorded"],
          ]}
          onClose={() => setLifting(null)}
        />
      )}
    </>
  );
}

const waitingAccount = (w: ValidationWait): string => {
  if (w.isUpi) return "UPI ID";
  const bank = w.bankName ?? "Bank not recorded";
  return w.last4 ? `${bank}, ends in ${w.last4}` : bank;
};

const ANSWER_TOAST = {
  YES: "The bank confirmed the account",
  NO: "The bank can’t confirm the account",
  NOT_YET: "The bank still hasn’t answered",
} as const;

/** Reads the bank's answer on one account again; the answer is written as if it had just arrived. */
function ReadAnswerDialog({
  wait,
  onClose,
}: Readonly<{ wait: ValidationWait; onClose: () => void }>) {
  const door = useDoor([WAITS_KEY, NAMES_KEY]);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Read the bank’s answer for ${wait.name ?? "this payee"}?`}
      description={
        wait.payee === "EXPERT"
          ? "We ask RazorpayX what the bank said. No money moves. If there is still no answer, ask them to press Check again on their Get paid page."
          : "We ask RazorpayX what the bank said. No money moves. If there is still no answer, ask an owner to save the bank account again."
      }
      confirmLabel="Read the answer"
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        await door(
          WAITS,
          {
            payee: wait.payee,
            payoutAccountId: wait.payoutAccountId,
            reason,
          },
          (data) => ANSWER_TOAST[validationReadSchema.parse(data).answer],
        );
      }}
    >
      <Facts
        items={[
          ["Account", waitingAccount(wait)],
          [
            "Waiting since",
            <OperatorTime key="since" value={wait.waitingSince} />,
          ],
        ]}
      />
    </ConfirmDialog>
  );
}

/** Accounts whose bank check has had no answer for more than a day, one page of them. */
function WaitingForTheBank() {
  const { basePath } = useBackofficeCapability();
  const [page, setPage] = useState(1);
  const [reading, setReading] = useState<ValidationWait | null>(null);
  const query = useQuery({
    queryKey: [...WAITS_KEY, page],
    queryFn: async () =>
      readListBody(
        await fetch(`${WAITS}?page=${page}&limit=${PAGE_SIZE}`),
        validationWaitsSchema,
        "The accounts waiting for the bank could not be loaded",
      ),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const waits = query.data?.waits ?? [];
  return (
    <>
      <ListPanel
        title="No answer from the bank for more than a day"
        loading={query.isPending}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="The accounts waiting for the bank could not be loaded"
        stale={query.isPlaceholderData}
        isEmpty={waits.length === 0}
        empty={
          <EmptyState
            title="No account is stuck"
            description="An account shows here when its check has had no answer for more than a day. Nothing is paid into it until then."
          />
        }
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total: query.data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {waits.map((wait) => (
          <ListRow
            roomy
            key={wait.payoutAccountId}
            href={
              wait.payee === "ORG"
                ? `${basePath}/organizations/${wait.payeeId}`
                : `${basePath}/users/${wait.payeeId}`
            }
            title={wait.name ?? "Removed user"}
            detail={
              <>
                {waitingAccount(wait)} · waiting since{" "}
                <OperatorTime value={wait.waitingSince} kind="date" />
              </>
            }
            actions={
              <Button variant="outline" onClick={() => setReading(wait)}>
                Read the answer
              </Button>
            }
          />
        ))}
      </ListPanel>
      {reading && (
        <ReadAnswerDialog wait={reading} onClose={() => setReading(null)} />
      )}
    </>
  );
}

/** Accounts nothing is paid into until a person decides: whose they are, which checks got no answer, and which freezes to lift. */
export function BankAccountsTab() {
  const { page, setPage } = useListParams();
  const [deciding, setDeciding] = useState<NameCheckAccount | null>(null);
  const query = useNameChecks(page);
  const accounts = query.data?.accounts ?? [];
  return (
    <>
      <ListPanel
        title="Whose account is it?"
        loading={query.isPending}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="The bank accounts could not be loaded"
        stale={query.isPlaceholderData}
        isEmpty={accounts.length === 0}
        empty={
          <EmptyState
            title="Every account has an answer"
            description="An account shows here when the name at the bank isn’t clearly the name on the expert’s PAN."
          />
        }
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total: query.data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {accounts.map((account) => (
          <ListRow
            roomy
            key={account.id}
            title={account.expertName ?? "Removed user"}
            detail={
              <>
                {account.bankRegisteredName
                  ? `Bank says “${account.bankRegisteredName}”`
                  : "The bank didn’t share a name"}{" "}
                ·{" "}
                {account.panHolderName
                  ? `PAN says “${account.panHolderName}”`
                  : "no PAN name yet"}{" "}
                · {accountOf(account)} · {proofOf(account)}
              </>
            }
            meta={
              account.nameCheck === "REFUSED" ? (
                <StatusBadge label="Refused" tone="neutral" />
              ) : (
                <StatusBadge label="Needs an answer" tone="warning" />
              )
            }
            actions={
              <Button variant="outline" onClick={() => setDeciding(account)}>
                {account.nameCheck === "REFUSED" ? "Look again" : "Decide"}
              </Button>
            }
          />
        ))}
      </ListPanel>
      <WaitingForTheBank />
      <FrozenPayees />
      {deciding && (
        <NameDecisionDialog
          account={deciding}
          onClose={() => setDeciding(null)}
        />
      )}
    </>
  );
}
