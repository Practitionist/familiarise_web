"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { z } from "zod";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Section } from "@/components/dashboard/Section";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import {
  FieldError,
  SettingsSaveBar,
  invalidProps,
} from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { PRIVACY_COMPLAINT_LIMITS as LIMITS } from "@/schemas/privacy-complaint";

const deletionResultSchema = z.object({ message: z.string() });
const filedSchema = z.object({ referenceNumber: z.string() });

/** The viewer's own support cases list, where a filed complaint is followed. */
const SUPPORT_CASES_HREF = "/dashboard/go/auto/support";

/** The privacy complaint form, posted to `POST /api/compliance/grievances`, which files a support case. */
export function GrievanceSection({
  bare = false,
}: Readonly<{
  /** Inside a settings row that already names it: no card and no title. */
  bare?: boolean;
}>) {
  const { toast } = useToast();
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [errors, setErrors] = useState<{
    subject?: string;
    description?: string;
  }>({});
  const [isSaving, setIsSaving] = useState(false);
  const [filedReference, setFiledReference] = useState<string | null>(null);

  const reset = () => {
    setSubject("");
    setDescription("");
    setErrors({});
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: typeof errors = {};
    if (subject.trim().length < LIMITS.subjectMin)
      found.subject = `Use at least ${LIMITS.subjectMin} characters.`;
    if (description.trim().length < LIMITS.descriptionMin)
      found.description = `Tell us a little more (at least ${LIMITS.descriptionMin} characters).`;
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setIsSaving(true);
    try {
      const res = await fetch("/api/compliance/grievances", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: subject.trim(),
          description: description.trim(),
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(data.error || "Please try again.");
      }
      const { referenceNumber } = filedSchema.parse(await res.json());
      reset();
      setFiledReference(referenceNumber);
      toast({ title: "Complaint filed", description: referenceNumber });
    } catch (error) {
      toast({
        title: "Couldn't send your complaint",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Section
      title={bare ? undefined : "Privacy complaint"}
      description="Tell us if you think we have mishandled your personal data. It becomes a support case with a reference number, which our grievance officer answers and you can follow in your support cases. If we don't resolve it, you can complain to the Data Protection Board of India."
      variant={bare ? "plain" : "card"}
    >
      {filedReference && (
        <output className="mb-4 block text-sm">
          Complaint filed. Your reference is <strong>{filedReference}</strong>.
          Follow it and read our reply in{" "}
          <Link href={SUPPORT_CASES_HREF} className="underline">
            your support cases
          </Link>
          .
        </output>
      )}
      <form onSubmit={submit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="grievance-subject">Subject</Label>
          <Input
            id="grievance-subject"
            value={subject}
            maxLength={LIMITS.subjectMax}
            onChange={(e) => setSubject(e.target.value)}
            {...invalidProps(errors.subject, "grievance-subject-error")}
          />
          <FieldError id="grievance-subject-error" message={errors.subject} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="grievance-description">What happened?</Label>
          <Textarea
            id="grievance-description"
            rows={5}
            value={description}
            maxLength={LIMITS.descriptionMax}
            onChange={(e) => setDescription(e.target.value)}
            {...invalidProps(errors.description, "grievance-description-error")}
          />
          <FieldError
            id="grievance-description-error"
            message={errors.description}
          />
        </div>
        <SettingsSaveBar
          isSaving={isSaving}
          isDirty={!!(subject || description)}
          onReset={reset}
          saveLabel="Send complaint"
          resetLabel="Clear"
        />
      </form>
    </Section>
  );
}

/** Permanent deletion and withdrawal of core consent, confirmed by typing the account's email. */
export function DeleteAccountSection({
  bare = false,
}: Readonly<{
  /** Inside a settings row that already names it: no card and no title. */
  bare?: boolean;
}>) {
  const { data: session } = useSession();
  const { toast } = useToast();
  const user = session?.user;

  return (
    <Section
      id={bare ? undefined : "delete-account"}
      title={bare ? undefined : "Withdraw consent & delete account"}
      description="Withdrawing the consent we need to run your account permanently closes it, signs you out everywhere and erases your personal details."
      variant={bare ? "plain" : "card"}
    >
      <div className="space-y-4">
        <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground space-y-1.5">
          <p className="font-medium text-foreground">
            What happens when you withdraw consent &amp; delete your account:
          </p>
          <ul className="list-disc pl-4 space-y-1">
            <li>
              <strong>Before you delete:</strong> Any active upcoming bookings,
              pending expert payouts, unsettled earnings, or open payment
              disputes must be completed or settled first.
            </li>
            <li>
              <strong>Your details are erased straight away:</strong> Your name,
              email, phone, bio and payout bank details are erased and you are
              signed out everywhere.
            </li>
            <li>
              <strong>The rest finishes on its own:</strong> Deleting your
              files, messages, saved cards and notification profile takes a few
              hours, longer if a service is down. We retry each one on our own,
              and our team steps in if one keeps failing.
            </li>
            <li>
              <strong>Your files are deleted:</strong> Your profile photos,
              intro video, certificate files and verification documents are
              deleted, as are the cover images of your own plans and products
              and the recordings of your one-to-one sessions and trials, whether
              you hosted or attended them.
            </li>
            <li>
              <strong>Class and webinar recordings are kept:</strong> Recordings
              of classes and webinars you hosted or attended are not deleted
              with your account. People who booked them can still watch them
              until they are deleted on the usual schedule: 1 year after a
              webinar or after a class&apos;s last session, or sooner if the
              organisation running it set a shorter time.
            </li>
            <li>
              <strong>Digital products:</strong> Products you sell yourself are
              taken off sale and their files deleted, so buyers can no longer
              download them. Products an organisation sells stay with the
              organisation. Free products you claimed are removed; a paid
              purchase is kept only as a payment record.
            </li>
            <li>
              <strong>Tax and accounting records are kept:</strong> If you have
              past payments, the law requires us to keep anonymised invoice,
              ledger and tax-deduction records for several years, up to 8.
            </li>
            <li>
              <strong>Complaints are kept:</strong> A privacy complaint you made
              stays on file as a support case, with what you wrote erased, and
              so does a report about you that we have not decided yet.
            </li>
          </ul>
        </div>
        {user?.email && (
          <ConfirmDialog
            trigger={
              <Button
                variant="outline"
                className="h-10 text-red-700 hover:text-red-700"
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Withdraw consent &amp; delete account
              </Button>
            }
            title="Withdraw consent and delete your account?"
            description="Your personal data and files will be erased, except the records and the class and webinar recordings listed above. All active consents will be withdrawn and your account permanently closed. This cannot be undone."
            requireTyped={user.email}
            confirmLabel="Delete my account"
            tone="destructive"
            onConfirm={async () => {
              const res = await fetchWithReauth(`/api/user/${user.id}`, {
                method: "DELETE",
              });
              if (!res.ok) {
                const data = (await res.json().catch(() => ({}))) as {
                  error?: string;
                };
                throw new Error(
                  data.error || "We couldn't delete your account.",
                );
              }
              const result = deletionResultSchema.safeParse(
                await res.json().catch(() => null),
              );
              toast({
                title: "Account deleted",
                description: result.data?.message,
              });
              // The account is gone, so home beats a sign-in page with a dead session.
              await signOutEverywhere("/");
            }}
          />
        )}
      </div>
    </Section>
  );
}
