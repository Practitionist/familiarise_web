"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";

import { addressCheckSchema, PrivacyRequestPanel } from "./PrivacyRequestPanel";
import { postDoor } from "./post-door";
import {
  addressMoveRequestSchema,
  addressMovesSchema,
  CompanyAddressPanel,
} from "./CompanyAddressPanel";
import {
  SecondCheckActions,
  SecondCheckFacts,
  staffRequestSchema,
} from "./SecondCheck";
import { CompanySignInPanel, companySignInSchema } from "./CompanySignInPanel";

const sessionsSchema = z.object({
  sessions: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      ipAddress: z.string().nullable(),
      createdAt: z.string(),
      lastSeenAt: z.string(),
    }),
  ),
  companySignIn: companySignInSchema.nullable(),
  addressMoves: addressMovesSchema,
  addressCheck: addressCheckSchema,
  addressMoveRequest: addressMoveRequestSchema.nullable(),
  erasureToAgree: staffRequestSchema.nullable(),
});

/**
 * Where the person is signed in. The read is logged by the route; signing them
 * out everywhere needs an admin and a reason.
 */
export function SignInsTab({
  userId,
  name,
}: Readonly<{ userId: string; name: string }>) {
  const { can } = useBackofficeCapability();
  const queryClient = useQueryClient();
  const queryKey = ["user-360", userId, "sessions"];
  const sessions = useQuery({
    queryKey,
    queryFn: async () =>
      readListBody(
        await fetch(`/api/admin/users/${encodeURIComponent(userId)}/sessions`),
        sessionsSchema,
        "Sign-ins could not load.",
      ),
  });
  const rows = sessions.data?.sessions ?? [];
  const company = sessions.data?.companySignIn;

  return (
    <div className="max-w-3xl space-y-3">
      <ListPanel
        title="Where they’re signed in"
        action={
          can("users.moderate") && rows.length > 0 ? (
            <ConfirmDialog
              trigger={
                <Button variant="outline" className="min-h-10">
                  Sign out everywhere
                </Button>
              }
              title={`Sign ${name} out everywhere?`}
              description="Every device below is signed out. They can sign in again."
              confirmLabel="Sign out everywhere"
              tone="destructive"
              requireReason={{ label: "Why" }}
              onConfirm={async ({ reason }) => {
                await postDoor(
                  `/api/admin/users/${encodeURIComponent(userId)}/sessions/revoke`,
                  { reason },
                );
                await queryClient.invalidateQueries({ queryKey });
              }}
            />
          ) : undefined
        }
        loading={sessions.isPending}
        failed={sessions.isError}
        onRetry={() => void sessions.refetch()}
        errorTitle="Sign-ins could not load"
        isEmpty={rows.length === 0}
        empty={
          <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
            Not signed in anywhere.
          </p>
        }
      >
        {rows.map((session) => (
          <ListRow
            key={session.id}
            title={session.label}
            detail={
              <>
                Last used <OperatorTime value={session.lastSeenAt} />, signed in{" "}
                <OperatorTime value={session.createdAt} />
                {session.ipAddress ? ` · ${session.ipAddress}` : ""}
              </>
            }
          />
        ))}
      </ListPanel>
      {company && (
        <CompanySignInPanel
          userId={userId}
          name={name}
          company={company}
          onDone={() => queryClient.invalidateQueries({ queryKey })}
        />
      )}
      {sessions.data && (
        <CompanyAddressPanel
          userId={userId}
          name={name}
          moves={sessions.data.addressMoves}
          check={sessions.data.addressCheck}
          request={sessions.data.addressMoveRequest}
          canMove={can("compliance.manage")}
          onChanged={() => queryClient.invalidateQueries({ queryKey })}
        />
      )}
      {sessions.data && can("compliance.manage") && (
        <PrivacyRequestPanel
          userId={userId}
          name={name}
          check={sessions.data.addressCheck}
          onDone={() => queryClient.invalidateQueries({ queryKey })}
        />
      )}
      {sessions.data?.erasureToAgree && (
        <ListPanel
          title="A deletion that needs a second person"
          loading={false}
          failed={false}
          onRetry={() => undefined}
          isEmpty={false}
          empty={null}
        >
          <ListRow
            title={`Delete ${name}'s account`}
            detail={<SecondCheckFacts request={sessions.data.erasureToAgree} />}
            actions={
              <SecondCheckActions
                request={sessions.data.erasureToAgree}
                onDone={() => queryClient.invalidateQueries({ queryKey })}
              />
            }
          />
        </ListPanel>
      )}
      <p className="text-[13px] text-muted-foreground">
        Looking at this list is logged.
        {!can("users.moderate") && " Only an admin can sign someone out."}
      </p>
    </div>
  );
}
