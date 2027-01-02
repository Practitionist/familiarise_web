"use client";

/**
 * A question to Familiarise from the page it is about: the page writes the
 * subject, the person fills one or two fields, and it opens a support case.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { throwSupportError } from "@/lib/support/error-copy";
import { supportKeys } from "@/lib/support/support-keys";

export interface AskField {
  key: string;
  label: string;
  placeholder?: string;
  optional?: boolean;
  /** One line instead of a box. */
  short?: boolean;
}

const createdCase = z.object({
  data: z.object({ id: z.string(), referenceNumber: z.string().nullish() }),
});

export function AskUsDialog({
  title,
  description,
  subject,
  reference,
  fields,
  about,
  onClose,
}: Readonly<{
  title: string;
  description: string;
  /** The case's title, which names what it is about. */
  subject: string;
  /** What finds the record it is about, added under what the person wrote. */
  reference?: string;
  fields: AskField[];
  /**
   * The organisation's billing team holds the conversation; null for a person who
   * may read billing but not write for it, whose question stays their own.
   */
  about: { organizationId: string } | null;
  onClose: () => void;
}>) {
  const id = useId();
  const intakeId = useRef<string | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>({});
  const missing = fields.some((f) => !f.optional && !values[f.key]?.trim());

  const send = useMutation({
    mutationFn: async () => {
      // Random v4, not newId(): an idempotency key.
      intakeId.current ??= crypto.randomUUID();
      const res = await fetch("/api/support/cases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          issueType: "BILLING_QUESTION",
          category: "BILLING_QUESTION",
          clientIntakeId: intakeId.current,
          title: subject.slice(0, 200),
          description: fields
            .filter((f) => values[f.key]?.trim())
            .map((f) => `${f.label}\n${values[f.key].trim()}`)
            .concat(reference ?? [])
            .join("\n\n"),
          ownershipScope: about ? "ORG_BILLING" : "PERSONAL",
          ...about,
        }),
      });
      if (!res.ok) await throwSupportError(res, "request create");
      return createdCase.parse(await res.json()).data;
    },
    onSuccess: ({ referenceNumber }) => {
      void queryClient.invalidateQueries({ queryKey: supportKeys.requests() });
      void queryClient.invalidateQueries({ queryKey: supportKeys.org() });
      toast({
        title: "Sent",
        description: `You’ll find the reply in Help & support${
          referenceNumber ? `, under ${referenceNumber}` : ""
        }.`,
      });
      onClose();
    },
  });

  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => !open && !send.isPending && onClose()}
    >
      <ResponsiveModalContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!missing && !send.isPending) send.mutate();
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>{title}</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              {description}
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          {fields.map((f) => {
            const props = {
              id: `${id}-${f.key}`,
              value: values[f.key] ?? "",
              placeholder: f.placeholder,
              onChange: (e: { target: { value: string } }) => {
                const { value } = e.target;
                setValues((v) => ({ ...v, [f.key]: value }));
              },
            };
            return (
              <div key={f.key} className="space-y-1.5">
                <Label htmlFor={props.id}>
                  {f.label}
                  {f.optional && (
                    <span className="ml-1 font-normal text-muted-foreground">
                      (optional)
                    </span>
                  )}
                </Label>
                {f.short ? (
                  <Input {...props} maxLength={200} className="min-h-10" />
                ) : (
                  <Textarea {...props} maxLength={3000} rows={3} />
                )}
              </div>
            );
          })}
          {send.isError && (
            <p role="alert" className="text-sm text-destructive">
              {send.error.message}
            </p>
          )}
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={send.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={missing || send.isPending}
            >
              {send.isPending ? "Sending…" : "Send"}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
