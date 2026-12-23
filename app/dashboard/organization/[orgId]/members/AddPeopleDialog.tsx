"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import type { OrgRole, Persona } from "@prisma/client";
import type { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { FieldError } from "@/components/ui/field-error";
import { useToast } from "@/hooks/use-toast";
import {
  errorMessageFromBody,
  validateOutboundPayload,
} from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  MEMBER_ROLE_LABEL,
  PERSONA_LABEL,
  getInvitablePersonas,
  getInvitableRoles,
} from "@/lib/labels/org-labels";
import {
  CreateInvitationPayloadSchema,
  CreateInvitationResponseSchema,
} from "@/schemas/organizations";

import { useOrgRole } from "../useOrgRole";
import { fetchWithIdentity } from "@/lib/auth/identity-header";

type InvitationBody = z.input<typeof CreateInvitationPayloadSchema>;

/** The body the dialog sends: a rung, plus the persona a MEMBER needs. */
export function invitationBody(
  email: string,
  role: OrgRole,
  persona: Persona | null,
): InvitationBody {
  return { email: email.trim(), role, persona };
}

/**
 * #1846 bucket C — every human-initiated add is an invitation the person
 * accepts, including the DPDP consent step. This dialog used to add an
 * existing account straight away as ACTIVE, skipping both; now it always
 * sends the invitation, whether or not the person already has an account.
 */
async function invitePerson(
  orgId: string,
  payload: InvitationBody,
): Promise<z.infer<typeof CreateInvitationResponseSchema>> {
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
        errorMessageFromBody(body, "Couldn't send the invitation."),
      ),
    );
  }
  return CreateInvitationResponseSchema.parse(await res.json());
}

export function AddPeopleDialog({
  orgId,
  canSponsor,
  canHost,
  disabledReason,
}: Readonly<{
  orgId: string;
  canSponsor: boolean;
  canHost: boolean;
  /** Set when the org can't take new people yet; disables the trigger. */
  disabledReason?: string;
}>) {
  // The server refuses OWNER from a non-owner; don't offer it.
  const { role: viewerRole, persona: viewerPersona } = useOrgRole(orgId);
  const roleOptions = getInvitableRoles({
    role: viewerRole,
    persona: viewerPersona,
  });
  const personaOptions = getInvitablePersonas(canSponsor, canHost);
  // Default to the org's common participant so the Selects are never blank.
  const defaultPersona: Persona | null = personaOptions.includes("LEARNER")
    ? "LEARNER"
    : (personaOptions[0] ?? null);
  const defaultRole: OrgRole = defaultPersona ? "MEMBER" : "MANAGER";

  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>(defaultRole);
  const [persona, setPersona] = useState<Persona | null>(defaultPersona);
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const mutation = useMutation({
    mutationFn: () => invitePerson(orgId, invitationBody(email, role, persona)),
    onSuccess: ({ emailDelivery }) => {
      void queryClient.invalidateQueries({ queryKey: ["org-members", orgId] });
      void queryClient.invalidateQueries({
        queryKey: ["org-invitations", orgId],
      });
      toast(
        emailDelivery === "daily_limit"
          ? {
              title: "Invitation created; email not sent",
              description: `This organization reached its daily limit for invitation emails. Copy ${email.trim()}'s invite link under Invitations, or send it again later.`,
            }
          : {
              // The answer comes before the mail provider's, so it promises no delivery.
              title: "Invitation created",
              description: `We're emailing it to ${email.trim()}. The list under Invitations shows whether the email went out; you can send it again or copy the link there.`,
            },
      );
      setOpen(false);
      setEmail("");
      setRole(defaultRole);
      setPersona(defaultPersona);
      setError(null);
    },
    onError: (err: Error) => setError(err.message),
  });

  return (
    <>
      <Button
        size="sm"
        onClick={() => setOpen(true)}
        disabled={disabledReason !== undefined}
        title={disabledReason}
      >
        <UserPlus className="mr-1 h-4 w-4" /> Add people
      </Button>
      <ResponsiveModal open={open} onOpenChange={setOpen}>
        <ResponsiveModalContent>
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>Add people</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              We email them an invitation. They join once they accept it and
              confirm how their data is used.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="add-people-email">Email</Label>
              <Input
                id="add-people-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="alice@acme.com"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="add-people-role">Role</Label>
              <Select value={role} onValueChange={(v) => setRole(v as OrgRole)}>
                <SelectTrigger id="add-people-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {roleOptions.map((value) => (
                    <SelectItem key={value} value={value}>
                      {MEMBER_ROLE_LABEL[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="add-people-persona">Takes part as</Label>
              <Select
                value={persona ?? "NONE"}
                onValueChange={(v) =>
                  setPersona(personaOptions.find((p) => p === v) ?? null)
                }
              >
                <SelectTrigger id="add-people-persona">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {role !== "MEMBER" && (
                    <SelectItem value="NONE">Manages only</SelectItem>
                  )}
                  {personaOptions.map((value) => (
                    <SelectItem key={value} value={value}>
                      {PERSONA_LABEL[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <FieldError message={error} />
          </div>
          <ResponsiveModalFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => mutation.mutate()}
              disabled={
                mutation.isPending ||
                !email.includes("@") ||
                (role === "MEMBER" && persona === null)
              }
            >
              {mutation.isPending ? "Sending…" : "Send invitation"}
            </Button>
          </ResponsiveModalFooter>
        </ResponsiveModalContent>
      </ResponsiveModal>
    </>
  );
}
