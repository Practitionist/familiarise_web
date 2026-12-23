"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { Loader2 } from "lucide-react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { caseKeyOf } from "@/lib/support/case-key";
import { throwSupportError } from "@/lib/support/error-copy";
import { supportKeys } from "@/lib/support/support-keys";
import { toOperatorWallTime } from "@/lib/time/operator-zone";
import {
  STAFF_COMPLAINT_CHANNELS,
  STAFF_COMPLAINT_RECEIVED_MAX_DAYS,
  staffComplaintBody,
  type StaffComplaint,
} from "@/schemas/staff-complaint";
import { UserSearchCombobox, type FoundUser } from "./UserSearchCombobox";

const Recorded = z.object({ id: z.string(), referenceNumber: z.string() });
const CATEGORIES = z.enum(["GRIEVANCE", "PRIVACY_COMPLAINT"]);
const CHANNEL = z.enum(STAFF_COMPLAINT_CHANNELS);

/** A complaint taken by phone or email becomes the complainant's own case, with its reference, receipt and deadline. */
export function RecordComplaintDialog({
  open,
  onOpenChange,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>) {
  const intakeId = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { basePath } = useBackofficeCapability();
  const [category, setCategory] =
    useState<StaffComplaint["category"]>("GRIEVANCE");
  const [channel, setChannel] = useState<StaffComplaint["channel"]>("PHONE");
  const [account, setAccount] = useState<FoundUser | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [reason, setReason] = useState("");
  const [receivedAt, setReceivedAt] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A retry reuses the intake key only while the complaint is unchanged.
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      intakeId.current = null;
      set(value);
    };

  const reset = () => {
    intakeId.current = null;
    setCategory("GRIEVANCE");
    setChannel("PHONE");
    setAccount(null);
    setName("");
    setEmail("");
    setSubject("");
    setDescription("");
    setReason("");
    setReceivedAt("");
    setError(null);
  };

  const record = useMutation({
    mutationFn: async () => {
      // Random v4, not newId(): an idempotency key.
      intakeId.current ??= crypto.randomUUID();
      const res = await fetch("/api/support/complaints", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          staffComplaintBody({
            category,
            channel,
            accountId: account?.id ?? null,
            name,
            email,
            subject,
            description,
            reason,
            clientIntakeId: intakeId.current,
            receivedAt,
          }),
        ),
      });
      if (!res.ok) await throwSupportError(res, "record a complaint");
      return Recorded.parse(await res.json());
    },
    onSuccess: (recorded) => {
      void queryClient.invalidateQueries({ queryKey: supportKeys.inbox() });
      reset();
      onOpenChange(false);
      toast({
        title: `Complaint recorded as ${recorded.referenceNumber}`,
        description: (
          <Link
            className="underline underline-offset-4"
            href={`${basePath}/support/${caseKeyOf({ kind: "case", id: recorded.id })}`}
          >
            Open case
          </Link>
        ),
      });
    },
    onError: (err: Error) => setError(err.message),
  });

  const needsAccount = category === "PRIVACY_COMPLAINT";
  // While a request is in flight nothing changes or closes: it may still commit under its key.
  const locked = record.isPending;
  const submit = () => {
    setError(null);
    if (!account && (needsAccount || !name.trim() || !email.trim())) {
      setError(
        needsAccount
          ? "Choose the complainant's account."
          : "Choose the complainant's account, or give their name and email.",
      );
      return;
    }
    record.mutate();
  };

  return (
    <ResponsiveModal
      open={open}
      onOpenChange={(next) => {
        if (locked) return;
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <ResponsiveModalContent className="sm:max-w-lg">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Record a complaint</ResponsiveModalTitle>
        </ResponsiveModalHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="complaint-category">Complaint *</Label>
              <Select
                value={category}
                disabled={locked}
                onValueChange={(v) => edit(setCategory)(CATEGORIES.parse(v))}
              >
                <SelectTrigger id="complaint-category">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="GRIEVANCE">Grievance</SelectItem>
                  <SelectItem value="PRIVACY_COMPLAINT">
                    Privacy complaint
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="complaint-channel">Received by *</Label>
              <Select
                value={channel}
                disabled={locked}
                onValueChange={(v) => edit(setChannel)(CHANNEL.parse(v))}
              >
                <SelectTrigger id="complaint-channel">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="PHONE">Phone</SelectItem>
                  <SelectItem value="EMAIL">Email</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="complaint-account">
              Complainant&apos;s account{needsAccount ? " *" : ""}
            </Label>
            <UserSearchCombobox
              id="complaint-account"
              value={account}
              onChange={(user) => {
                if (!locked) edit(setAccount)(user);
              }}
            />
          </div>
          {!account && !needsAccount && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="complaint-name">Name, if no account</Label>
                <Input
                  id="complaint-name"
                  disabled={locked}
                  value={name}
                  onChange={(e) => edit(setName)(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="complaint-email">Email, if no account</Label>
                <Input
                  id="complaint-email"
                  type="email"
                  disabled={locked}
                  value={email}
                  onChange={(e) => edit(setEmail)(e.target.value)}
                />
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="complaint-received">
              When it was received (India time)
            </Label>
            <Input
              id="complaint-received"
              type="datetime-local"
              disabled={locked}
              value={receivedAt}
              max={toOperatorWallTime(new Date())}
              onChange={(e) => edit(setReceivedAt)(e.target.value)}
              aria-describedby="complaint-received-hint"
            />
            <p
              id="complaint-received-hint"
              className="text-xs text-muted-foreground"
            >
              Leave empty if it arrived just now. Its deadlines count from this
              time, at most {STAFF_COMPLAINT_RECEIVED_MAX_DAYS} days back.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="complaint-subject">Subject *</Label>
            <Input
              id="complaint-subject"
              disabled={locked}
              value={subject}
              onChange={(e) => edit(setSubject)(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="complaint-description">
              The complaint, as they put it *
            </Label>
            <Textarea
              id="complaint-description"
              rows={5}
              disabled={locked}
              value={description}
              onChange={(e) => edit(setDescription)(e.target.value)}
              aria-describedby="complaint-description-hint"
            />
            <p
              id="complaint-description-hint"
              className="text-xs text-muted-foreground"
            >
              The complainant gets the same reference, receipt and deadline as a
              complaint they filed themselves.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="complaint-reason">Why you are recording it *</Label>
            <Input
              id="complaint-reason"
              disabled={locked}
              value={reason}
              onChange={(e) => edit(setReason)(e.target.value)}
              placeholder="For example: complaint phoned in to the grievance line"
            />
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>
        <ResponsiveModalFooter>
          <Button
            variant="outline"
            disabled={locked}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button onClick={submit} disabled={locked}>
            {record.isPending && (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />
            )}
            Record complaint
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
