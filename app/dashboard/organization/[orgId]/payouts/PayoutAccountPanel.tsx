"use client";

/** Payouts › Bank account: where the organisation is paid, and changing it. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField, TwoFields } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import { Panel } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { useRerenderAfter } from "@/hooks/useRerenderAfter";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";
import { PAYOUT_ACCOUNT_COOLING_OFF_MS } from "@/lib/payments/payouts/payout-requirements";
import type { Tone } from "@/lib/ui/tone";
import { ZonedDay } from "../billing/ZonedDay";
import { FormDialog } from "../settings/parts";
import { payoutsKey, refreshPayouts, sendPayoutChange } from "./payout-api";

const account = z.object({
  accountHolderName: z.string(),
  accountNumberLast4: z.string(),
  bankName: z.string(),
  ifscCode: z.string().nullable(),
  status: z.enum([
    "PENDING_VERIFICATION",
    "VERIFIED",
    "FAILED_VERIFICATION",
    "SUSPENDED",
  ]),
  payoutsAllowedFromAt: z.string().nullish(),
  payoutsFrozenAt: z.string().nullish(),
});
type Account = z.output<typeof account>;
const answer = z.object({ payoutAccount: account.nullable() });

const STATUS: Record<Account["status"], { label: string; tone: Tone }> = {
  PENDING_VERIFICATION: { label: "Being checked", tone: "caution" },
  VERIFIED: { label: "Checked", tone: "success" },
  FAILED_VERIFICATION: { label: "Couldn’t be checked", tone: "critical" },
  SUSPENDED: { label: "Can’t be used", tone: "critical" },
};

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER = /^\d{9,18}$/;
const WAIT_HOURS = PAYOUT_ACCOUNT_COOLING_OFF_MS / 3_600_000;

function AccountDialog({
  orgId,
  first,
  onClose,
}: Readonly<{ orgId: string; first: boolean; onClose: () => void }>) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    holder: "",
    number: "",
    again: "",
    bank: "",
    ifsc: "",
  });
  const set = (key: keyof typeof form) => (value: string) =>
    setForm((f) => ({ ...f, [key]: value }));
  const number = form.number.replaceAll(/\s/g, "");
  const again = form.again.replaceAll(/\s/g, "");
  const ifsc = form.ifsc.trim().toUpperCase();

  const [problem, setProblem] = useState<string | null>(null);
  const wrong = (): string | null => {
    if (form.holder.trim().length < 2) {
      return "Enter the name exactly as the bank has it.";
    }
    if (!ACCOUNT_NUMBER.test(number)) {
      return "Account numbers have 9 to 18 digits.";
    }
    if (number !== again) return "The two account numbers don’t match.";
    if (!form.bank.trim()) return "Enter the bank’s name.";
    return IFSC.test(ifsc) ? null : "IFSC codes look like HDFC0001234.";
  };

  const save = useMutation({
    mutationFn: async () =>
      answer.parse(
        await sendPayoutChange(orgId, "payout-account", "PUT", {
          accountHolderName: form.holder.trim(),
          bankName: form.bank.trim(),
          accountNumber: number,
          ifscCode: ifsc,
        }),
      ),
    onSuccess: async ({ payoutAccount }) => {
      await refreshPayouts(queryClient, orgId);
      toast(
        payoutAccount?.status === "VERIFIED"
          ? { title: "Bank account saved and checked" }
          : {
              title: "Bank account saved",
              description: "We’re checking it now. It can take a few minutes.",
            },
      );
      onClose();
    },
    onError: (error: Error) => setProblem(error.message),
  });

  return (
    <FormDialog
      title={first ? "Add a bank account" : "Change the bank account"}
      description="We send ₹1 to check it. Every owner here gets an email about it."
      submitLabel="Save account"
      pendingLabel="Checking…"
      isPending={save.isPending}
      problem={problem}
      onClose={onClose}
      onSubmit={() => {
        const found = wrong();
        setProblem(found);
        if (!found) save.mutate();
      }}
    >
      <TextField
        label="Name on the account"
        hint="Exactly as the bank has it."
        value={form.holder}
        maxLength={200}
        onChange={set("holder")}
      />
      <TwoFields>
        <TextField
          label="Account number"
          value={form.number}
          autoComplete="off"
          maxLength={34}
          onChange={set("number")}
        />
        <TextField
          label="Account number again"
          value={form.again}
          autoComplete="off"
          maxLength={34}
          onChange={set("again")}
        />
      </TwoFields>
      <TwoFields>
        <TextField
          label="Bank"
          value={form.bank}
          maxLength={120}
          onChange={set("bank")}
        />
        <TextField
          label="IFSC"
          placeholder="HDFC0001234"
          value={form.ifsc}
          maxLength={11}
          onChange={set("ifsc")}
        />
      </TwoFields>
      <p className="text-[13px] leading-5 text-muted-foreground">
        For safety, payouts to these details start {WAIT_HOURS} hours after you
        save them, even if you already use this account. A first account added
        before you’ve earned anything doesn’t wait. We keep only the last four
        digits.
      </p>
    </FormDialog>
  );
}

/** What keeps payouts from this account right now. */
function Held({ held }: Readonly<{ held: Account }>) {
  const from = held.payoutsAllowedFromAt ?? null;
  useRerenderAfter(from);
  if (held.payoutsFrozenAt) {
    return (
      <Note
        tone="error"
        action={
          <Button asChild variant="outline" className="min-h-10 bg-background">
            <Link href="/dashboard/go/auto/support">Ask us</Link>
          </Button>
        }
      >
        <strong className="font-semibold">Payouts are stopped.</strong> No money
        is sent until our team has checked this account with you.
      </Note>
    );
  }
  if (held.status === "FAILED_VERIFICATION" || held.status === "SUSPENDED") {
    return (
      <Note tone="error">
        <strong className="font-semibold">
          We can’t pay into this account.
        </strong>{" "}
        Check the name, number and IFSC, then save them again.
      </Note>
    );
  }
  return from && Date.parse(from) > Date.now() ? (
    <Note>
      For safety, payouts to this account start on{" "}
      <ZonedDay at={from} withTime />.
    </Note>
  ) : null;
}

export function PayoutAccountPanel({
  orgId,
  canEdit,
}: Readonly<{ orgId: string; canEdit: boolean }>) {
  const [editing, setEditing] = useState(false);
  const read = useQuery({
    queryKey: [...payoutsKey(orgId), "account"],
    queryFn: () => getJson(orgApi(orgId, "payout-account"), answer),
  });

  if (read.isError && !read.data) {
    return (
      <ErrorState
        title="We couldn’t load the bank account"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void read.refetch()}
      />
    );
  }
  if (!read.data) return <PanelRowsSkeleton rows={3} />;
  const saved = read.data.payoutAccount;

  return (
    <>
      {saved && <Held held={saved} />}
      {saved ? (
        <Panel
          title="Bank account"
          padded
          action={
            canEdit && (
              <Button
                variant="ghost"
                className="min-h-10"
                onClick={() => setEditing(true)}
              >
                Change it
              </Button>
            )
          }
        >
          <KeyValueList
            items={[
              { label: "Name", value: saved.accountHolderName },
              {
                label: "Bank",
                value: `${saved.bankName}, ending ${saved.accountNumberLast4}`,
              },
              { label: "IFSC", value: saved.ifscCode ?? "Not added" },
              {
                label: "Status",
                value: <StatusBadge {...STATUS[saved.status]} size="sm" />,
              },
            ]}
          />
        </Panel>
      ) : (
        <Panel>
          <EmptyState
            className="px-5"
            title="No bank account yet"
            description={
              canEdit
                ? "Add the account you’d like to be paid into."
                : "An owner adds the account you’re paid into."
            }
            action={
              canEdit && (
                <Button className="min-h-10" onClick={() => setEditing(true)}>
                  Add a bank account
                </Button>
              )
            }
          />
        </Panel>
      )}
      {!canEdit && saved && (
        <p className="text-sm text-muted-foreground">
          Only an owner can change the bank account.
        </p>
      )}
      {editing && (
        <AccountDialog
          orgId={orgId}
          first={saved === null}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}
