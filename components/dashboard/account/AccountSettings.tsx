"use client";

import { useCallback, useEffect, useState } from "react";

import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { useSession } from "@/lib/auth-client";
import { DATA_CONSENT_ANCHOR } from "@/lib/dashboard/account-href";
import { AccountDetailsSection, zoneName } from "./AccountDetailsSection";
import { AccountRow } from "./AccountRow";
import { ConsentSection } from "./ConsentSection";
import { EmailSection } from "./EmailSection";
import {
  ErasureRequestUnread,
  KeepAccount,
  useOpenErasureRequest,
} from "./KeepAccount";
import {
  ConnectedAccountsSection,
  PasswordSection,
  SessionsSection,
} from "./SignInSecuritySection";
import { DeleteAccountSection, GrievanceSection } from "./PrivacySection";

export interface AccountSettingsProps {
  /**
   * The Account section's own URL. Social account linking returns here.
   */
  returnHref: string;
}

type RowKey =
  | "email"
  | "password"
  | "devices"
  | "accounts"
  | "consent"
  | "complaint"
  | "delete";

/** The signed-in person's own facts, and the form that changes them. */
function YourDetails() {
  const user = useSession().data?.user;
  const [editing, setEditing] = useState(false);
  const [mounted, setMounted] = useState(false);
  const facts = [
    { label: "Name", value: user?.name },
    { label: "Email", value: user?.email },
    { label: "Phone", value: user?.phone },
    { label: "Address", value: user?.address },
    { label: "Time zone", value: user?.timezone && zoneName(user.timezone) },
    { label: "Photo", value: user?.image ? "Added" : null },
  ].map((fact) => ({
    label: fact.label,
    value: fact.value || (
      <span className="text-muted-foreground">Not added</span>
    ),
  }));

  return (
    <Panel
      title="Your details"
      padded
      action={
        <Button
          type="button"
          variant="ghost"
          className="h-10"
          aria-expanded={editing}
          onClick={() => {
            setMounted(true);
            setEditing(!editing);
          }}
        >
          {editing ? "Close" : "Edit details"}
        </Button>
      }
    >
      {!editing && <KeyValueList items={facts} />}
      {mounted && (
        <div hidden={!editing}>
          <AccountDetailsSection bare />
        </div>
      )}
    </Panel>
  );
}

/** What the closed "Delete account" row says, by where the person's deletion request stands. */
const DELETE_ROW = {
  none: {
    detail: "Withdraw consent, close your account and erase your details",
    action: "Delete account",
  },
  PENDING: {
    detail: "You asked us to delete this account. You can still keep it.",
    action: "Keep or delete",
  },
  IN_PROGRESS: {
    detail: "We have started deleting this account",
    action: "See details",
  },
};

/**
 * Settings › Account, the same component in both personal trees: details,
 * sign-in and privacy, as rows that open their editors. Each editor saves on
 * its own.
 */
export function AccountSettings({
  returnHref,
}: Readonly<AccountSettingsProps>) {
  const [open, setOpen] = useState<Partial<Record<RowKey, boolean>>>({});
  const setRow = useCallback(
    (key: RowKey) => (next: boolean) =>
      setOpen((rows) => (rows[key] === next ? rows : { ...rows, [key]: next })),
    [],
  );
  // A refused connection returns here with `?error=`; its row explains it.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has("error")) {
      setRow("accounts")(true);
    }
  }, [setRow]);
  // Stable per row: a row with an anchor listens for the hash through it.
  const [openConsent] = useState(() => setRow("consent"));
  const [openDelete] = useState(() => setRow("delete"));
  const { request: erasure, retry: retryErasure } = useOpenErasureRequest();

  const closeAccount = () => {
    openDelete(true);
    document
      .getElementById("delete-account")
      ?.scrollIntoView({ behavior: "smooth" });
  };

  return (
    <div className="space-y-6">
      <YourDetails />

      <Panel title="Sign-in">
        <PanelRows>
          <AccountRow
            title="Email"
            detail="The address you sign in with and where we write to you"
            action="Change"
            open={!!open.email}
            onOpenChange={setRow("email")}
          >
            <EmailSection />
          </AccountRow>
          <AccountRow
            title="Password"
            detail="The password you sign in with"
            action="Change"
            open={!!open.password}
            onOpenChange={setRow("password")}
          >
            <PasswordSection bare />
          </AccountRow>
          <AccountRow
            title="Signed-in devices"
            detail="Where your account is open, and signing out"
            action="See devices"
            open={!!open.devices}
            onOpenChange={setRow("devices")}
          >
            <SessionsSection bare />
          </AccountRow>
          <AccountRow
            title="Connected accounts"
            detail="Other ways to sign in to this account"
            action="Manage"
            open={!!open.accounts}
            onOpenChange={setRow("accounts")}
          >
            <ConnectedAccountsSection returnHref={returnHref} bare />
          </AccountRow>
        </PanelRows>
      </Panel>

      <Panel title="Privacy">
        <PanelRows>
          <AccountRow
            id={DATA_CONSENT_ANCHOR}
            title="Data consent and privacy rights"
            detail="Your current choices, and a copy of your data"
            action="Review"
            open={!!open.consent}
            onOpenChange={openConsent}
          >
            <ConsentSection bare onCloseAccount={closeAccount} />
          </AccountRow>
          <AccountRow
            title="Privacy complaint"
            detail="Tell us about a problem with your data"
            action="Start"
            open={!!open.complaint}
            onOpenChange={setRow("complaint")}
          >
            <GrievanceSection bare />
          </AccountRow>
          <AccountRow
            id="delete-account"
            title="Delete account"
            {...DELETE_ROW[erasure?.status ?? "none"]}
            destructive={!erasure}
            open={!!open.delete}
            onOpenChange={openDelete}
          >
            <div className="space-y-6">
              {erasure && <KeepAccount request={erasure} />}
              {retryErasure && <ErasureRequestUnread retry={retryErasure} />}
              <DeleteAccountSection bare />
            </div>
          </AccountRow>
        </PanelRows>
      </Panel>
    </div>
  );
}
