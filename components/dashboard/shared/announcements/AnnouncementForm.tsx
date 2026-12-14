"use client";

import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { z } from "zod";

import { AnnouncementBanner } from "@/components/AnnouncementBar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  draftOf,
  draftProblem,
  draftWindow,
  NEW_ANNOUNCEMENT_DRAFT,
  type AnnouncementDraft,
} from "@/lib/announcements/announcement-draft";
import { announcementState } from "@/lib/announcements/announcement-state";
import type { Announcement } from "@/lib/backoffice/people-list-schemas";

export const ANNOUNCEMENTS_API = "/api/announcements";

const inboxAudienceSchema = z.object({
  data: z.object({ eligible: z.number().nullable(), cap: z.number() }),
});
type InboxAudience = z.infer<typeof inboxAudienceSchema>["data"];

async function fetchInboxAudience(): Promise<InboxAudience> {
  const response = await fetch(`${ANNOUNCEMENTS_API}/audience`);
  const parsed = inboxAudienceSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (!response.ok || !parsed.success) {
    throw new Error("Could not count the inbox audience.");
  }
  return parsed.data.data;
}

/** The count an inbox post would reach, with the tick that confirms it. */
function InboxAudienceNotice({
  counting,
  error,
  audience,
  confirmed,
  onConfirm,
}: Readonly<{
  counting: boolean;
  error: string | null;
  audience: InboxAudience | undefined;
  confirmed: boolean;
  onConfirm: (confirmed: boolean) => void;
}>) {
  if (counting || (!audience && !error)) {
    return <p className="text-muted-foreground">Counting eligible users…</p>;
  }
  if (error || !audience) {
    return <p className="text-destructive">{error}</p>;
  }
  if (audience.eligible === null) {
    return (
      <p className="text-destructive">
        More than {audience.cap.toLocaleString("en-IN")} users are eligible,
        which is over the inbox limit. Create the announcement without posting
        to inboxes.
      </p>
    );
  }
  return (
    <div className="flex items-start gap-2">
      <Checkbox
        id="confirmInboxRuns"
        checked={confirmed}
        onCheckedChange={(checked) => onConfirm(checked === true)}
        className="mt-0.5"
      />
      <Label htmlFor="confirmInboxRuns" className="leading-5">
        Post to {audience.eligible.toLocaleString("en-IN")} eligible{" "}
        {audience.eligible === 1 ? "user" : "users"}. Each recipient counts once
        against the monthly notification quota.
      </Label>
    </div>
  );
}

/** A date and time typed and read as India time. */
function WallTimeField({
  id,
  label,
  value,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}>) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="datetime-local"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

/**
 * The one announcement form: `announcement` is the row being edited, or null
 * for a new one. Only a new announcement can also be posted to inboxes, and
 * only while it would be live.
 */
export function AnnouncementForm({
  announcement,
  pending,
  error,
  onCancel,
  onSubmit,
}: Readonly<{
  announcement: Announcement | null;
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (draft: AnnouncementDraft, postToInbox: boolean) => void;
}>) {
  const [draft, setDraft] = useState<AnnouncementDraft>(() =>
    announcement ? draftOf(announcement) : NEW_ANNOUNCEMENT_DRAFT,
  );
  const [postToInbox, setPostToInbox] = useState(false);
  const [confirmedCount, setConfirmedCount] = useState(false);
  const id = useId();
  const isNew = announcement === null;
  const set = (patch: Partial<AnnouncementDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  // A change to when the banner shows voids a count confirmed before it.
  const setWindow = (
    patch: Partial<
      Pick<AnnouncementDraft, "isActive" | "startWall" | "endWall">
    >,
  ) => {
    set(patch);
    setConfirmedCount(false);
  };

  const problem = draftProblem(draft);
  const liveNow = announcementState(draftWindow(draft), new Date()) === "live";
  const posting = isNew && postToInbox && liveNow;

  // Counted only while an inbox post is being considered; an earlier count is
  // dropped while it is recounted, so it can never be the one confirmed.
  const inboxAudience = useQuery({
    queryKey: ["admin-announcements", "inbox-audience"],
    enabled: posting,
    gcTime: 0,
    queryFn: fetchInboxAudience,
  });
  const eligible = inboxAudience.data?.eligible;
  const inboxReady =
    !posting ||
    (confirmedCount &&
      !inboxAudience.isFetching &&
      eligible !== undefined &&
      eligible !== null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (problem || !inboxReady) return;
    onSubmit(draft, posting);
  };

  return (
    <form onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>
          {isNew ? "New announcement" : "Edit announcement"}
        </DialogTitle>
        <DialogDescription>
          A banner across the top of the site for every visitor.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4 py-4">
        <div className="space-y-2">
          <Label htmlFor={`${id}-title`}>Title</Label>
          <Input
            id={`${id}-title`}
            value={draft.title}
            onChange={(event) => set({ title: event.target.value })}
            required
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-content`}>Banner text</Label>
          <Textarea
            id={`${id}-content`}
            value={draft.content}
            onChange={(event) => set({ content: event.target.value })}
            required
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor={`${id}-link-url`}>Link URL (optional)</Label>
            <Input
              id={`${id}-link-url`}
              type="url"
              value={draft.linkUrl}
              onChange={(event) => set({ linkUrl: event.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-link-text`}>Link text</Label>
            <Input
              id={`${id}-link-text`}
              value={draft.linkText}
              onChange={(event) => set({ linkText: event.target.value })}
              placeholder="Learn more"
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor={`${id}-background`}>Background colour</Label>
            <Input
              id={`${id}-background`}
              type="color"
              value={draft.backgroundColor}
              onChange={(event) => set({ backgroundColor: event.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-text-colour`}>Text colour</Label>
            <Input
              id={`${id}-text-colour`}
              type="color"
              value={draft.textColor}
              onChange={(event) => set({ textColor: event.target.value })}
            />
          </div>
        </div>
        <section aria-label="Banner preview" className="space-y-2">
          <p className="text-sm font-medium">Preview</p>
          <AnnouncementBanner announcement={draft} className="rounded-md" />
        </section>
        <div className="grid grid-cols-2 gap-4">
          <WallTimeField
            id={`${id}-start`}
            label="Starts (India time, optional)"
            value={draft.startWall}
            onChange={(startWall) => setWindow({ startWall })}
          />
          <WallTimeField
            id={`${id}-end`}
            label="Ends (India time, optional)"
            value={draft.endWall}
            onChange={(endWall) => setWindow({ endWall })}
          />
        </div>
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
        <div className="flex items-center gap-2">
          <Switch
            id={`${id}-active`}
            checked={draft.isActive}
            onCheckedChange={(isActive) => setWindow({ isActive })}
          />
          <Label htmlFor={`${id}-active`}>Active</Label>
        </div>
        {isNew && (
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${id}-inbox`}
              checked={posting}
              disabled={!liveNow}
              onCheckedChange={(checked) => {
                setPostToInbox(checked === true);
                setConfirmedCount(false);
              }}
              aria-describedby={`${id}-inbox-help`}
              className="mt-0.5"
            />
            <div className="space-y-1">
              <Label htmlFor={`${id}-inbox`}>
                Also post to users&apos; notification inbox
              </Label>
              <p
                id={`${id}-inbox-help`}
                className="text-xs text-muted-foreground"
              >
                {liveNow
                  ? "Rings the bell right away for every user who allows in-app notifications. An inbox post cannot be recalled, and later edits change only the banner."
                  : "Only an announcement that is live as soon as it is created can be posted to inboxes."}
              </p>
            </div>
          </div>
        )}
        {posting && (
          <div
            className="space-y-2 rounded-md border p-3 text-sm"
            aria-live="polite"
          >
            <InboxAudienceNotice
              counting={inboxAudience.isPending || inboxAudience.isFetching}
              error={inboxAudience.error?.message ?? null}
              audience={inboxAudience.data}
              confirmed={confirmedCount}
              onConfirm={setConfirmedCount}
            />
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={pending || problem !== null || !inboxReady}
        >
          {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {isNew ? "Create" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
