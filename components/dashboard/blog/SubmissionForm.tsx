"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { BLOG_CATEGORIES } from "@/lib/blog/categories";
import {
  BLOG_CONFIRMATIONS,
  BLOG_SUBMISSION_ENDPOINTS,
  type BlogFileView,
  type ExpertBlogSubmission,
} from "@/lib/blog-submissions/contract";
import {
  EMPTY_DRAFT,
  currentImages,
  draftFrom,
  parseDraft,
  type DraftErrors,
  type SubmissionDraft,
} from "@/lib/blog-submissions/form";
import { blogFileRefusal } from "@/lib/blog-submissions/upload-client";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

import { FilePicker } from "./FilePicker";

/** An invalid control, or the first control of a file picker with an error. */
const FIRST_PROBLEM =
  '[aria-invalid="true"], fieldset[aria-describedby] button, fieldset[aria-describedby] input';

function Field({
  id,
  label,
  error,
  hint,
  children,
}: Readonly<{
  id: string;
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
}>) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

function Tick({
  id,
  label,
  checked,
  onChange,
  error,
}: Readonly<{
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  error?: string;
}>) {
  return (
    <div className="space-y-1">
      <div className="flex items-start gap-2">
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={(value) => onChange(value === true)}
          className="mt-0.5"
          {...invalidProps(error, `${id}-error`)}
        />
        <Label htmlFor={id} className="font-normal leading-snug">
          {label}
        </Label>
      </div>
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}

/** The article form: a first version, or with `submission` a new version of it. */
export function SubmissionForm({
  submission,
  pendingFiles,
  onFilesChanged,
  onSent,
  onCancel,
}: Readonly<{
  submission?: ExpertBlogSubmission;
  pendingFiles: BlogFileView[];
  /** Re-reads the list, so an upload or a removal shows. */
  onFilesChanged: () => Promise<void>;
  onSent: () => Promise<void>;
  onCancel?: () => void;
}>) {
  const [draft, setDraft] = useState<SubmissionDraft>(() =>
    submission ? draftFrom(submission) : EMPTY_DRAFT,
  );
  const [errors, setErrors] = useState<DraftErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(0);
  const prefix = useId();

  const set = (patch: Partial<SubmissionDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const id = (name: keyof SubmissionDraft) => `${prefix}-${name}`;
  const aria = (name: keyof SubmissionDraft) =>
    invalidProps(errors[name], `${id(name)}-error`);

  const topics =
    BLOG_CATEGORIES.find((entry) => entry.id === draft.category)
      ?.subcategories ?? [];
  const articles = pendingFiles.filter((file) => file.kind === "ARTICLE");
  const images = [
    ...(submission ? currentImages(submission) : []),
    ...pendingFiles.filter((file) => file.kind === "IMAGE"),
  ];
  const busy = (on: boolean) => setUploading((n) => n + (on ? 1 : -1));
  const removeFile = async (file: BlogFileView) => {
    const res = await fetch(BLOG_SUBMISSION_ENDPOINTS.file(file.id), {
      method: "DELETE",
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      throw new Error(blogFileRefusal(body, "The file was not removed."));
    }
    await onFilesChanged();
  };

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const parsed = parseDraft(draft);
    setFailure(null);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      // Keyboard and screen reader users land on the first problem.
      requestAnimationFrame(() => {
        const first = form.querySelector<HTMLElement>(FIRST_PROBLEM);
        first?.scrollIntoView({ block: "center" });
        first?.focus({ preventScroll: true });
      });
      return;
    }
    setErrors({});
    setSending(true);
    try {
      const res = await fetch(
        submission
          ? BLOG_SUBMISSION_ENDPOINTS.resubmit(submission.id)
          : BLOG_SUBMISSION_ENDPOINTS.mine,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(parsed.input),
        },
      );
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        throw new Error(
          errorMessageFromBody(body, "Your article was not sent. Try again."),
        );
      }
      setDraft(EMPTY_DRAFT);
      await onSent();
    } catch (cause) {
      setFailure(
        cause instanceof Error ? cause.message : "Your article was not sent.",
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <form noValidate onSubmit={(event) => void send(event)}>
      <div className="max-w-2xl space-y-5">
        <Field id={id("title")} label="Title" error={errors.title}>
          <Input
            id={id("title")}
            value={draft.title}
            maxLength={120}
            onChange={(e) => set({ title: e.target.value })}
            {...aria("title")}
          />
        </Field>
        <Field
          id={id("summary")}
          label="Summary"
          hint="One sentence that says what a reader will learn."
          error={errors.summary}
        >
          <Textarea
            id={id("summary")}
            rows={2}
            value={draft.summary}
            maxLength={300}
            onChange={(e) => set({ summary: e.target.value })}
            {...aria("summary")}
          />
        </Field>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field id={id("category")} label="Category" error={errors.category}>
            <Select
              value={draft.category}
              onValueChange={(category) => set({ category, subcategory: "" })}
            >
              <SelectTrigger id={id("category")} {...aria("category")}>
                <SelectValue placeholder="Choose a category" />
              </SelectTrigger>
              <SelectContent>
                {BLOG_CATEGORIES.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field
            id={id("subcategory")}
            label="Topic"
            error={errors.subcategory}
          >
            <Select
              // Remounted per category, so the old topic's label does not linger.
              key={draft.category}
              value={draft.subcategory}
              disabled={topics.length === 0}
              onValueChange={(subcategory) => set({ subcategory })}
            >
              <SelectTrigger id={id("subcategory")} {...aria("subcategory")}>
                <SelectValue placeholder="Choose a topic" />
              </SelectTrigger>
              <SelectContent>
                {topics.map((topic) => (
                  <SelectItem key={topic.id} value={topic.id}>
                    {topic.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>

        <FilePicker
          kind="ARTICLE"
          files={articles}
          selected={draft.articleFileId ? [draft.articleFileId] : []}
          onSelect={([articleFileId = ""]) => set({ articleFileId })}
          onUploaded={onFilesChanged}
          onRemove={removeFile}
          onBusyChange={busy}
          error={errors.articleFileId}
        />
        <FilePicker
          kind="IMAGE"
          files={images}
          selected={draft.imageFileIds}
          onSelect={(imageFileIds) => set({ imageFileIds })}
          onUploaded={onFilesChanged}
          onRemove={removeFile}
          onBusyChange={busy}
          error={errors.imageFileIds}
        />

        <Field
          id={id("sources")}
          label="Sources (optional)"
          hint="Links or references for the facts and figures you use."
          error={errors.sources}
        >
          <Textarea
            id={id("sources")}
            rows={3}
            value={draft.sources}
            maxLength={3000}
            onChange={(e) => set({ sources: e.target.value })}
            {...aria("sources")}
          />
        </Field>
        <Field
          id={id("authorBio")}
          label="Your bio"
          hint="Two lines shown with your article."
          error={errors.authorBio}
        >
          <Textarea
            id={id("authorBio")}
            rows={2}
            value={draft.authorBio}
            maxLength={300}
            onChange={(e) => set({ authorBio: e.target.value })}
            {...aria("authorBio")}
          />
        </Field>

        <div className="space-y-3">
          <Tick
            id={id("containsAdvice")}
            label="Contains financial, tax, legal or health advice"
            checked={draft.containsAdvice}
            onChange={(containsAdvice) => set({ containsAdvice })}
          />
          <Tick
            id={id("confirmsOwnWork")}
            label={BLOG_CONFIRMATIONS.ownWork}
            checked={draft.confirmsOwnWork}
            onChange={(confirmsOwnWork) => set({ confirmsOwnWork })}
            error={errors.confirmsOwnWork}
          />
          <Tick
            id={id("confirmsMayPublish")}
            label={BLOG_CONFIRMATIONS.mayPublish}
            checked={draft.confirmsMayPublish}
            onChange={(confirmsMayPublish) => set({ confirmsMayPublish })}
            error={errors.confirmsMayPublish}
          />
        </div>

        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={sending || uploading > 0}>
            {sending
              ? "Sending…"
              : submission
                ? "Send new version"
                : "Submit article"}
          </Button>
          {onCancel && (
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </div>
    </form>
  );
}
