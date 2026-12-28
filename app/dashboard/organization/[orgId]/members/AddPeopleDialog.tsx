"use client";

/**
 * Invite one or several people with the same role. Every add is an invitation
 * the person accepts, consent included, whether or not they have an account.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { OrgRole, Persona } from "@prisma/client";
import { useState } from "react";
import { z } from "zod";

import { SelectField, TwoFields } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveModalTrigger,
} from "@/components/ui/responsive-modal";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import {
  errorMessageFromBody,
  validateOutboundPayload,
} from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  MEMBER_ROLE_LABEL,
  MemberRoleSchema,
  getInvitablePersonas,
  getInvitableRoles,
} from "@/lib/labels/org-labels";
import {
  CreateInvitationPayloadSchema,
  CreateInvitationResponseSchema,
} from "@/schemas/organizations";

import { useOrgRole } from "../useOrgRole";
import { TAKES_PART } from "./people-words";

type InvitationBody = z.input<typeof CreateInvitationPayloadSchema>;

/** The body the dialog sends: a rung, plus the persona a MEMBER needs. */
export function invitationBody(
  email: string,
  role: OrgRole,
  persona: Persona | null,
): InvitationBody {
  return { email: email.trim(), role, persona };
}

const emailAddress = z.string().email();

/** The addresses typed, apart at commas, semicolons, spaces and new lines. */
export function typedAddresses(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

async function invitePerson(orgId: string, payload: InvitationBody) {
  const res = await fetchWithIdentity(
    `/api/organizations/${orgId}/invitations`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validateOutboundPayload(CreateInvitationPayloadSchema, payload),
      ),
    },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(
      humanizeOrgError(
        errorMessageFromBody(
          body,
          "That invitation wasn’t sent. Please try again.",
        ),
      ),
    );
  }
  return CreateInvitationResponseSchema.parse(await res.json());
}

function doneMessage(sent: { email: string; capped: boolean }[]) {
  const capped = sent.filter((s) => s.capped);
  if (sent.length === 1) {
    const [{ email }] = sent;
    return capped.length
      ? {
          title: "Invitation created; email not sent",
          description: `This organization reached its daily limit for invitation emails. Copy ${email}'s invite link under Invitations, or send it again later.`,
        }
      : {
          // The answer comes before the mail provider's, so it promises no delivery.
          title: "Invitation created",
          description: `We're emailing it to ${email}. The list under Invitations shows whether the email went out; you can send it again or copy the link there.`,
        };
  }
  return {
    title: `${sent.length} invitations created`,
    description: capped.length
      ? `${capped.length} weren't emailed because today's daily limit is used up. Copy their links under Invitations, or send them later.`
      : "The list under Invitations shows whether each email went out.",
  };
}

export function AddPeopleDialog({
  orgId,
  canSponsor,
  canHost,
}: Readonly<{ orgId: string; canSponsor: boolean; canHost: boolean }>) {
  // The server refuses OWNER from a non-owner; don't offer it.
  const { role: viewerRole, persona: viewerPersona } = useOrgRole(orgId);
  const roleOptions = getInvitableRoles({
    role: viewerRole,
    persona: viewerPersona,
  });
  const personaOptions = getInvitablePersonas(canSponsor, canHost);
  // Default to the org's common participant so the choices are never blank.
  const defaultPersona: Persona | null = personaOptions.includes("LEARNER")
    ? "LEARNER"
    : (personaOptions[0] ?? null);
  const defaultRole: OrgRole = defaultPersona ? "MEMBER" : "MANAGER";

  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [role, setRole] = useState<OrgRole>(defaultRole);
  const [persona, setPersona] = useState<Persona | null>(defaultPersona);
  const [errors, setErrors] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const addresses = typedAddresses(text);
  const wrong = addresses.filter((a) => !emailAddress.safeParse(a).success);

  const send = async () => {
    setSending(true);
    setErrors([]);
    const sent: { email: string; capped: boolean }[] = [];
    const failed: { email: string; message: string }[] = [];
    for (const email of addresses) {
      try {
        const answer = await invitePerson(
          orgId,
          invitationBody(email, role, persona),
        );
        sent.push({ email, capped: answer.emailDelivery === "daily_limit" });
      } catch (error) {
        failed.push({
          email,
          message:
            error instanceof Error
              ? error.message
              : "Check your connection and try again.",
        });
      }
    }
    setSending(false);
    if (sent.length > 0) {
      void queryClient.invalidateQueries({ queryKey: ["org-members", orgId] });
      void queryClient.invalidateQueries({
        queryKey: ["org-invitations", orgId],
      });
      toast(doneMessage(sent));
    }
    // Only what failed stays in the box, each with why.
    setText(failed.map((f) => f.email).join("\n"));
    if (failed.length === 0) {
      setOpen(false);
      setRole(defaultRole);
      setPersona(defaultPersona);
      return;
    }
    setErrors(
      failed.map((f) =>
        addresses.length === 1 ? f.message : `${f.email}: ${f.message}`,
      ),
    );
  };

  return (
    <ResponsiveModal open={open} onOpenChange={(o) => !sending && setOpen(o)}>
      <ResponsiveModalTrigger asChild>
        <Button className="min-h-10">Invite people</Button>
      </ResponsiveModalTrigger>
      <ResponsiveModalContent>
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Invite people</ResponsiveModalTitle>
          <ResponsiveModalDescription>
            They get an email and join once they accept it and agree how their
            data is used.
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="invite-emails">Email addresses</Label>
            <Textarea
              id="invite-emails"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="alice@acme.com, bob@acme.com"
              aria-describedby="invite-emails-hint"
            />
            <p
              id="invite-emails-hint"
              className="text-[13px] text-muted-foreground"
            >
              Several at once is fine: use commas or new lines.
            </p>
          </div>
          <TwoFields>
            <SelectField
              label="Role"
              value={role}
              onChange={(v) => setRole(MemberRoleSchema.parse(v))}
              options={roleOptions.map((value) => ({
                value,
                label: MEMBER_ROLE_LABEL[value],
              }))}
            />
            <SelectField
              label="Takes part as"
              value={persona ?? "NONE"}
              onChange={(v) =>
                setPersona(personaOptions.find((p) => p === v) ?? null)
              }
              options={[
                ...(role === "MEMBER"
                  ? []
                  : [{ value: "NONE", label: "Manages only" }]),
                ...personaOptions.map((value) => ({
                  value,
                  label: TAKES_PART[value],
                })),
              ]}
            />
          </TwoFields>
          {canHost && (
            <p className="text-sm text-muted-foreground">
              People who teach are checked by Familiarise before anyone can book
              them.
            </p>
          )}
          {wrong.length > 0 && (
            <p className="text-[13px] text-muted-foreground">
              Finish or remove: {wrong.join(", ")}
            </p>
          )}
          <FieldError message={errors.join(" ") || null} />
        </div>
        <ResponsiveModalFooter>
          <Button
            variant="outline"
            className="min-h-10"
            disabled={sending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            className="min-h-10"
            onClick={() => void send()}
            disabled={
              sending ||
              addresses.length === 0 ||
              wrong.length > 0 ||
              (role === "MEMBER" && persona === null)
            }
          >
            {sending
              ? "Sending…"
              : addresses.length > 1
                ? "Send invitations"
                : "Send invitation"}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
