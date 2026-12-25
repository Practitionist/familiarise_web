"use client";

import { useEffect, useState } from "react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AREA,
  FIELD,
  LABEL,
  MUTED,
  Panel,
  SECONDARY_BUTTON,
} from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { cn } from "@/utils/tailwind";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { X } from "lucide-react";
import { z } from "zod";
import { StepButtons } from "./StepButtons";
import type { StepProps } from "./types";
import {
  SELF_SERVICE_MEMBER_ROLES,
  memberRoleLabel,
  narrowSelfServiceRole,
  type SelfServiceMemberRole,
} from "@/lib/labels/org-labels";

export function InviteTeamStep({
  onNext,
  onBack,
  initialData,
  onDraftChange,
}: StepProps) {
  const [rawInput, setRawInput] = useState(initialData.inviteInput ?? "");
  const [emails, setEmails] = useState<string[]>(
    initialData.inviteEmails ?? [],
  );
  const [role, setRole] = useState<SelfServiceMemberRole>(
    narrowSelfServiceRole(initialData.inviteRole),
  );
  const [invalidEmails, setInvalidEmails] = useState<string[]>([]);

  useEffect(() => {
    onDraftChange?.({
      inviteEmails: emails,
      inviteRole: role,
      inviteInput: rawInput,
    });
  }, [emails, role, rawInput, onDraftChange]);

  const addEmails = () => {
    setInvalidEmails([]);
    const candidates = rawInput
      .split(/[,\n;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const valid: string[] = [];
    const invalid: string[] = [];
    for (const candidate of candidates) {
      if (z.string().email().safeParse(candidate).success) {
        if (!emails.includes(candidate) && !valid.includes(candidate)) {
          valid.push(candidate);
        }
      } else {
        invalid.push(candidate);
      }
    }

    if (invalid.length > 0) {
      setInvalidEmails(invalid);
    }
    if (valid.length > 0) {
      setEmails((prev) => [...prev, ...valid]);
      setRawInput("");
    }
  };

  const removeEmail = (email: string) => {
    setEmails((prev) => prev.filter((e) => e !== email));
  };

  const handleSubmit = () => {
    onNext({ inviteEmails: emails, inviteRole: role });
  };

  const persona = (initialData.canSponsor ?? true) ? "LEARNER" : "EXPERT";
  const roleName = (r: SelfServiceMemberRole) =>
    memberRoleLabel(r, r === "MEMBER" ? persona : null);

  return (
    <div className="space-y-5">
      <Panel
        title="Invite your team"
        sub="Optional. You can invite people later too."
      >
        <div className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="emails" className={LABEL}>
              Email addresses
            </Label>
            <Textarea
              id="emails"
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              rows={3}
              placeholder={"neha@yourcompany.in\narjun@yourcompany.in"}
              className={AREA}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>
              One on each line, or with commas or semicolons between them.
              Repeats are ignored.
            </p>
          </div>
          <button
            type="button"
            className={SECONDARY_BUTTON}
            onClick={addEmails}
            disabled={!rawInput.trim()}
          >
            Add these
          </button>

          {invalidEmails.length > 0 && (
            <OnboardingNotice
              title={
                invalidEmails.length === 1
                  ? "1 address couldn’t be added"
                  : `${invalidEmails.length} addresses couldn’t be added`
              }
            >
              <p className="break-all">{invalidEmails.join(", ")}</p>
            </OnboardingNotice>
          )}

          {emails.length > 0 && (
            <div>
              <h3 className="mb-2 font-bold">
                {emails.length} {emails.length === 1 ? "person" : "people"} to
                invite
              </h3>
              <ul className="max-h-60 divide-y divide-zinc-200 overflow-y-auto border-y border-zinc-200">
                {emails.map((email) => (
                  <li
                    key={email}
                    className="flex min-h-12 items-center justify-between gap-3"
                  >
                    <span className="min-w-0 break-all">{email}</span>
                    <button
                      type="button"
                      onClick={() => removeEmail(email)}
                      aria-label={`Remove ${email}`}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-zinc-100"
                    >
                      <X aria-hidden="true" className="h-5 w-5" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="max-w-xl space-y-2">
            <Label htmlFor="inviteRole" className={LABEL}>
              They join as
            </Label>
            <Select
              value={role}
              // The raw string is parsed through the shared enum.
              onValueChange={(v) => setRole(narrowSelfServiceRole(v))}
            >
              <SelectTrigger id="inviteRole" className={FIELD}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SELF_SERVICE_MEMBER_ROLES.map((r) => (
                  <SelectItem key={r} value={r}>
                    {roleName(r)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className={cn("text-[0.9375rem]", MUTED)}>
              The same for everyone in this list. You can change it for each
              person later.
            </p>
          </div>
        </div>
      </Panel>

      <StepButtons
        embedded={!!onDraftChange}
        onBack={onBack}
        skip={() => onNext({ inviteEmails: [], inviteRole: role })}
        onClick={handleSubmit}
        label={onDraftChange ? "Continue" : "Next"}
      />
    </div>
  );
}
