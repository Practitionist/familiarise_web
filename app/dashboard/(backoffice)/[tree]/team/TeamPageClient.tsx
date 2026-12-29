"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CancelImpactNotice } from "@/components/dashboard/backoffice/door-impact";
import {
  Facts,
  plural,
  RowButton,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  Initials,
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

import { MemberDrawer } from "./MemberDrawer";
import {
  ROW_ACTIONS,
  teamRosterSchema,
  type MemberRow,
  type RowAction,
} from "./team-row-actions";

const QUERY_KEY = ["team"] as const;
const MEMBERS_API = "/api/admin/team/members";
const MOST_DAYS = 365;

/** Makes an account for a new colleague, who then gets an email to set it up. */
function AddMemberDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<MemberRow["role"]>("STAFF");
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Add someone to the team"
      description="They get an email to choose a password, and set up two-step sign-in the first time they come in."
      confirmLabel="Add them"
      canConfirm={email.trim() !== "" && name.trim() !== ""}
      requireReason={{}}
      onConfirm={async ({ reason }) => {
        await door(
          MEMBERS_API,
          { email: email.trim(), name: name.trim(), role, reason },
          (data) =>
            data.setupLinkSent === true
              ? `Added. ${email.trim()} has an email with a link that works for 30 minutes`
              : `Added, but the email didn’t go. Ask ${email.trim()} to use “Forgot password” on the sign-in page`,
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="member-name"
          label="Full name"
          value={name}
          onChange={setName}
          autoComplete="off"
        />
        <TextField
          id="member-email"
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="off"
        />
      </div>
      <Choice<MemberRow["role"]>
        hideLegend
        legend="What they may do"
        value={role}
        onChange={setRole}
        options={[
          {
            value: "STAFF",
            title: "Staff",
            detail:
              "Answers people. Can see the money, and refund small amounts from a case.",
          },
          {
            value: "ADMIN",
            title: "Admin",
            detail: "Everything: refunds, payouts, accounts and settings.",
          },
        ]}
      />
    </ConfirmDialog>
  );
}

/** One step about a colleague; a suspension also asks how long, and for a typed word. */
function MemberActionDialog({
  row,
  action,
  onClose,
}: Readonly<{ row: MemberRow; action: RowAction; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const [days, setDays] = useState("30");
  const { path, method, body, label, description, done, destructive, toRole } =
    ROW_ACTIONS[action];
  const suspending = action === "suspend";
  const name = row.name ?? row.email;
  const roleTitle = `Make ${name} ${toRole === "ADMIN" ? "an admin" : "staff"}?`;
  const daysOk = /^\d+$/.test(days) && +days >= 1 && +days <= MOST_DAYS;
  return (
    <ConfirmDialog
      open
      wide={suspending}
      tone={destructive ? "destructive" : "default"}
      onOpenChange={(open) => !open && onClose()}
      title={toRole ? roleTitle : `${label}: ${name}`}
      description={description}
      confirmLabel={label}
      canConfirm={!suspending || daysOk}
      requireReason={{}}
      requireTyped={suspending ? TYPED_CONFIRM_WORDS.cancel : undefined}
      // The word confirms one length, so it clears when that changes.
      confirmFor={days}
      onConfirm={async ({ reason, typed }) => {
        await door(
          `${MEMBERS_API}/${row.id}${path}`,
          {
            ...body,
            ...(suspending ? { suspensionDays: +days, confirm: typed } : {}),
            reason,
          },
          done,
          method,
        );
      }}
    >
      {toRole && (
        <Facts
          items={[
            ["Role now", userRoleLabel(row.role)],
            ["Role after", userRoleLabel(toRole)],
            ["Where they are signed in", "Signed out everywhere"],
          ]}
        />
      )}
      {suspending && (
        <>
          <CancelImpactNotice userId={row.id} />
          <TextField
            id="suspend-days"
            label="For how many days"
            inputMode="numeric"
            value={days}
            onChange={setDays}
            problem={daysOk ? null : `A number from 1 to ${MOST_DAYS}.`}
          />
        </>
      )}
    </ConfirmDialog>
  );
}

/**
 * Everyone who can reach this console. A row opens one person. Only a viewer
 * with `users.moderate`, the surface the routes check, is offered a change.
 */
export function TeamPageClient() {
  const { can, viewerId, basePath } = useBackofficeCapability();
  const mayManage = can("users.moderate");
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    action: RowAction;
    row: MemberRow;
  } | null>(null);

  const { data, isPending, isError, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () =>
      readListBody(
        await fetch(MEMBERS_API),
        teamRosterSchema,
        "The team could not be loaded",
      ),
  });
  const members = data?.members ?? [];
  // The drawer reads the list, so a change made elsewhere shows in both.
  const open = members.find((member) => member.id === openId);

  return (
    <>
      <PageHeader
        title="Team"
        description="Everyone who can use this side of the site."
        actions={
          mayManage && (
            <Button className="min-h-10" onClick={() => setAdding(true)}>
              Add someone
            </Button>
          )
        }
      />
      <ListPanel
        loading={isPending}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="The team could not be loaded"
        isEmpty={members.length === 0}
        empty={<EmptyState title="Nobody is on the team yet" />}
      >
        {members.map((row) => (
          <ListRow
            roomy
            key={row.id}
            lead={<Initials name={row.name ?? row.email} />}
            title={
              <RowButton onClick={() => setOpenId(row.id)}>
                {row.name ?? row.email}
                {row.id === viewerId && " (you)"}
              </RowButton>
            }
            detail={
              <>
                <span className="block">{row.email}</span>
                <span className="block">
                  {userRoleLabel(row.role)} ·{" "}
                  {plural(row.openCases, "open case")} ·{" "}
                  {row.lastActiveAt ? "last here " : ""}
                  <OperatorTime
                    value={row.lastActiveAt}
                    fallback="never signed in"
                  />
                </span>
              </>
            }
            meta={
              <>
                {row.banned && (
                  <StatusBadge label="Suspended" tone="critical" />
                )}
                {!row.twoFactorEnabled && (
                  <StatusBadge label="No two-step sign-in" tone="warning" />
                )}
              </>
            }
          />
        ))}
      </ListPanel>
      {adding && <AddMemberDialog onClose={() => setAdding(false)} />}
      {open && (
        <MemberDrawer
          row={open}
          basePath={basePath}
          viewerId={viewerId}
          actionsSince={data?.actionsSince ?? ""}
          onAction={
            mayManage
              ? (action) => {
                  setPending({ action, row: open });
                  setOpenId(null);
                }
              : undefined
          }
          onClose={() => setOpenId(null)}
        />
      )}
      {pending && (
        <MemberActionDialog {...pending} onClose={() => setPending(null)} />
      )}
    </>
  );
}
