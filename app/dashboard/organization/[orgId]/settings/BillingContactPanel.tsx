"use client";

/** Settings › Billing contact: who gets invoices, how the organisation pays, and its purchase-order rule. */
import { useState } from "react";
import { z } from "zod";

import { TextField } from "@/components/dashboard/form/fields";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { AskUsDialog } from "@/components/dashboard/shared/support/AskUsDialog";
import { AskAboutLicenceDialog } from "../contracts/AskAboutLicence";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { PAY_BY, WHAT_IT_MEANS } from "../billing/billing-words";
import { useOrgRole } from "../useOrgRole";
import { ChangePayDialog } from "./ChangePayDialog";
import { FormProblem, SwitchRow, useKeptForm, WithSettings } from "./parts";
import { useSaveSettings, type OrgSettings } from "./settings-api";

const MAX_DAYS = 180;

function Contact({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { toast } = useToast();
  const { version, billingEmail, paymentTermsDays, billingAccount } =
    data.profile;
  const invoiced = billingAccount?.fundingSource === "INVOICE";
  const saved = {
    email: billingEmail ?? "",
    days: String(paymentTermsDays),
  };
  const { form, set, reset } = useKeptForm(saved, version);
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveSettings(orgId, version);
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        const email = form.email.trim();
        const days = Number(form.days);
        if (!z.string().email().safeParse(email).success) {
          setProblem("Enter an email address for your invoices.");
          return;
        }
        if (
          form.days.trim() === "" ||
          !Number.isInteger(days) ||
          days < 0 ||
          days > MAX_DAYS
        ) {
          setProblem(`Days to pay is a whole number up to ${MAX_DAYS}.`);
          return;
        }
        setProblem(null);
        save.mutate(
          {
            ...(email !== saved.email && { billingEmail: email }),
            ...(form.days !== saved.days && { paymentTermsDays: days }),
          },
          {
            onSuccess: () => toast({ title: "Saved" }),
            onError: (error) => setProblem(refusalText(error)),
          },
        );
      }}
    >
      <Panel title="Billing contact" padded>
        <div className="space-y-4">
          <TextField
            className="sm:max-w-md"
            label="Send invoices to"
            type="email"
            value={form.email}
            onChange={set("email")}
            hint="Reminders about late invoices go here too."
          />
          {invoiced && (
            <TextField
              className="sm:max-w-[200px]"
              label="Days to pay"
              type="number"
              value={form.days}
              onChange={set("days")}
              hint="Agreed with Familiarise."
            />
          )}
        </div>
      </Panel>
      <FormProblem text={problem} />
      <SettingsSaveBar
        guardLeave
        isDirty={form.email !== saved.email || form.days !== saved.days}
        isSaving={save.isPending}
        onReset={() => {
          setProblem(null);
          reset();
        }}
      />
    </form>
  );
}

function HowYouPay({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can, orgName } = useOrgRole(orgId);
  const [open, setOpen] = useState<
    "change" | "invoice" | "licence" | "blocked" | null
  >(null);
  const { billingAccount: account, status } = data.profile;
  if (!account) return null;
  const { fundingSource, creditLimitPaise } = account;
  const limit =
    creditLimitPaise === null
      ? WHAT_IT_MEANS.INVOICE
      : `Up to ${rupees(creditLimitPaise)} unpaid at a time`;
  const close = () => setOpen(null);
  const about = can("supportCases.billing.manage")
    ? { organizationId: orgId }
    : null;
  return (
    <Panel title="How you pay">
      <PanelRows>
        <PanelRow
          title={PAY_BY[fundingSource]}
          detail={
            fundingSource === "INVOICE" ? limit : WHAT_IT_MEANS[fundingSource]
          }
          actions={
            can("billing.fundingSource.switch") && (
              <Button
                variant="outline"
                className="min-h-10"
                aria-label="Change how you pay"
                disabled={status !== "ACTIVE"}
                onClick={() => setOpen("change")}
              >
                Change
              </Button>
            )
          }
        />
        {fundingSource !== "INVOICE" && (
          <PanelRow
            title="Would you rather get a monthly invoice?"
            detail="We set it up for you once we’ve agreed a limit."
            actions={
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setOpen("invoice")}
              >
                Ask us for monthly invoices
              </Button>
            }
          />
        )}
        {fundingSource !== "LICENSE" && (
          <PanelRow
            title="Would you rather pay a licence fee?"
            detail="We agree the fee with you and set it up."
            actions={
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setOpen("licence")}
              >
                Ask us about a licence
              </Button>
            }
          />
        )}
      </PanelRows>
      {status !== "ACTIVE" && (
        <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground sm:px-5">
          You can change this once we’ve checked your organisation.
        </p>
      )}
      {open === "change" && (
        <ChangePayDialog orgId={orgId} onAskUs={setOpen} onClose={close} />
      )}
      {open === "licence" && (
        <AskAboutLicenceDialog orgId={orgId} onClose={close} />
      )}
      {open === "invoice" && (
        <AskUsDialog
          title="Ask us for monthly invoices"
          description="We check your organisation, agree a limit with you, and switch it on."
          subject={`${orgName} would like to pay by monthly invoice`}
          about={about}
          fields={[
            {
              key: "spend",
              label: "How much do you expect to spend in a month?",
              placeholder: "For example, about ₹1,50,000",
              short: true,
            },
            {
              key: "more",
              label: "Anything we should know?",
              placeholder: "For example, purchase orders, or who approves it",
              optional: true,
            },
          ]}
          onClose={close}
        />
      )}
      {open === "blocked" && (
        <AskUsDialog
          title="Ask us about changing how you pay"
          description="We can return wallet money, invoice you early or finish what is open."
          subject={`${orgName} wants to change how it pays`}
          about={about}
          fields={[
            {
              key: "need",
              label: "What do you need?",
              placeholder:
                "For example, invoice us for December now, so we can move to a wallet",
            },
          ]}
          onClose={close}
        />
      )}
    </Panel>
  );
}

function PurchaseOrderRule({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can } = useOrgRole(orgId);
  const { toast } = useToast();
  const { version, requiresPO, status } = data.profile;
  const save = useSaveSettings(orgId, version);
  if (!can("settings.ownerFields")) return null;
  return (
    <Panel title="Purchase orders">
      <ul>
        <SwitchRow
          title="Ask for a purchase order every time"
          detail="We don’t start a contract or send an invoice without one. Turn it on only if your finance team needs it."
          checked={requiresPO}
          disabled={status !== "ACTIVE" || save.isPending}
          onChange={(on) =>
            save.mutate(
              { requiresPO: on },
              {
                onSuccess: () => toast({ title: "Saved" }),
                onError: (error) =>
                  toast({
                    title: "Not saved",
                    description: refusalText(error),
                    variant: "destructive",
                  }),
              },
            )
          }
        />
      </ul>
    </Panel>
  );
}

export const BillingContactPanel = ({ orgId }: Readonly<{ orgId: string }>) => (
  <WithSettings orgId={orgId}>
    {(data) => (
      <div className="space-y-6">
        <Contact orgId={orgId} data={data} />
        {data.profile.canSponsor && (
          <>
            <HowYouPay orgId={orgId} data={data} />
            <PurchaseOrderRule orgId={orgId} data={data} />
          </>
        )}
      </div>
    )}
  </WithSettings>
);
