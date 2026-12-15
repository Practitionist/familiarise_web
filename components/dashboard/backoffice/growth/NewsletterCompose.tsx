"use client";

import { NewsletterMailingListMemberSource } from "@prisma/client";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Mail, Send } from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
import { broadcastSendBody } from "@/lib/backoffice/people-door-bodies";
import {
  audiencePreviewSchema,
  broadcastResultSchema,
  type AudiencePreview,
} from "@/lib/backoffice/people-list-schemas";
import {
  BROADCAST_AUDIENCE_LIMIT,
  settledSendable,
} from "@/lib/newsletter/broadcast-audience";

import { EVERYONE, NewsletterAudience } from "./NewsletterAudience";
import { NewsletterPreview } from "./NewsletterPreview";
import {
  describeAudience,
  people,
  postBroadcast,
  toAudience,
} from "./newsletter-requests";

type SendMode = "test" | "warmup" | "all";

/** Why fewer people than match will receive it. */
function skippedLine(counted: AudiencePreview): string {
  return `${counted.matching.toLocaleString("en-IN")} confirmed subscribers match; ${counted.skippedNoConsent} have no live marketing consent, ${counted.skippedSuppressed} are suppressed and ${counted.skippedHeld} are held before launch.`;
}

/** The newsletter being written: its audience, the message beside its preview, and the sends. */
export function NewsletterCompose() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [subject, setSubject] = useState("");
  const [htmlBody, setHtmlBody] = useState("");
  const [sources, setSources] = useState<NewsletterMailingListMemberSource[]>(
    [],
  );
  const [role, setRole] = useState(EVERYONE);
  const [tags, setTags] = useState("");
  // Applied when the field loses focus, so the count is not redone per keystroke.
  const [tagsDraft, setTagsDraft] = useState("");
  const [warmupLimit, setWarmupLimit] = useState(50);
  const audience = toAudience(sources, tags, role);

  const counted = useQuery({
    queryKey: ["admin-newsletter-audience", audience],
    queryFn: () =>
      postBroadcast({ mode: "preview", audience }, audiencePreviewSchema),
    placeholderData: keepPreviousData,
  });

  const broadcast = useMutation({
    mutationFn: ({ mode, reason }: { mode: SendMode; reason?: string }) =>
      postBroadcast(
        broadcastSendBody({
          mode,
          subject,
          htmlBody,
          reason,
          audience,
          warmupLimit,
        }),
        broadcastResultSchema,
      ),
    onSuccess: (result, { mode }) => {
      toast({
        title: mode === "test" ? "Test sent to you" : "Newsletter sent",
        description: `${result.sent} sent, ${result.failed} failed, ${result.total} addressed.`,
      });
      if (mode === "test") return;
      setSubject("");
      setHtmlBody("");
      void queryClient.invalidateQueries({ queryKey: ["admin-newsletter"] });
    },
  });

  // Null while the count is stale, loading or failed; a send to the list stays off until it settles.
  const settled = settledSendable(counted);
  const sendable = settled ?? 0;
  const countReady = settled !== null;
  const overLimit = sendable > BROADCAST_AUDIENCE_LIMIT;
  const warmupCount = Math.min(warmupLimit, sendable);
  const messageReady = subject.trim() !== "" && htmlBody.trim() !== "";
  const listSendOff =
    broadcast.isPending || !messageReady || !countReady || sendable === 0;

  const sendTest = () =>
    broadcast.mutate(
      { mode: "test" },
      {
        onError: (error) =>
          toast({
            title: "The test was not sent",
            description: error.message,
            variant: "destructive",
          }),
      },
    );

  return (
    <div className="space-y-6">
      <NewsletterAudience
        sources={sources}
        role={role}
        tags={tagsDraft}
        onSourcesChange={setSources}
        onRoleChange={setRole}
        onTagsChange={setTagsDraft}
        onTagsCommit={() => setTags(tagsDraft)}
      />

      <div className="space-y-1 text-sm" aria-live="polite">
        <p>
          <span className="font-medium">Sending to:</span>{" "}
          {describeAudience(audience)}.{" "}
          {countReady
            ? `${people(sendable)} will receive it.`
            : "Counting the audience…"}
        </p>
        {countReady && counted.data && (
          <p className="text-muted-foreground">{skippedLine(counted.data)}</p>
        )}
        {overLimit && (
          <p className="text-destructive">
            This audience is above {BROADCAST_AUDIENCE_LIMIT} recipients, the
            most one send reaches. Narrow it or use a warm-up send.
          </p>
        )}
        {counted.isError && (
          <p className="text-destructive">
            The audience count did not load, so sending stays off until it does.
          </p>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="newsletter-subject">Subject</Label>
            <Input
              id="newsletter-subject"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder="What is new at Familiarise"
              maxLength={200}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="newsletter-body">Body (HTML)</Label>
            <Textarea
              id="newsletter-body"
              value={htmlBody}
              onChange={(event) => setHtmlBody(event.target.value)}
              placeholder="<p>Hello…</p>"
              rows={16}
              className="font-mono text-sm"
            />
            <p className="text-xs text-muted-foreground">
              An unsubscribe footer is added to every message.
            </p>
          </div>
        </div>
        <NewsletterPreview subject={subject} htmlBody={htmlBody} />
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <Button
          variant="outline"
          disabled={broadcast.isPending || !messageReady}
          onClick={sendTest}
        >
          <Mail className="mr-2 h-4 w-4" /> Send test to me
        </Button>

        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="newsletter-warmup" className="text-xs">
              Warm-up size
            </Label>
            <Input
              id="newsletter-warmup"
              type="number"
              min={1}
              max={BROADCAST_AUDIENCE_LIMIT}
              value={warmupLimit}
              onChange={(event) =>
                setWarmupLimit(
                  Math.min(
                    BROADCAST_AUDIENCE_LIMIT,
                    Math.max(1, Number(event.target.value) || 1),
                  ),
                )
              }
              className="w-24"
            />
          </div>
          <ConfirmDialog
            trigger={
              <Button variant="secondary" disabled={listSendOff}>
                Warm-up send (first {warmupCount})
              </Button>
            }
            title={`Send to ${people(warmupCount)}?`}
            description={`"${subject.trim()}" goes out now to the ${people(warmupCount)} in this audience who confirmed most recently. An email cannot be recalled.`}
            confirmLabel="Send warm-up"
            requireReason={{ label: "Reason" }}
            onConfirm={async ({ reason }) => {
              await broadcast.mutateAsync({ mode: "warmup", reason });
            }}
          />
        </div>

        <ConfirmDialog
          trigger={
            <Button disabled={listSendOff || overLimit}>
              <Send className="mr-2 h-4 w-4" />
              {broadcast.isPending ? "Sending…" : "Send newsletter"}
            </Button>
          }
          title={`Send to ${people(sendable)}?`}
          description={`"${subject.trim()}" goes out now to: ${describeAudience(audience)}. An email cannot be recalled.`}
          confirmLabel="Send newsletter"
          requireReason={{ label: "Reason" }}
          onConfirm={async ({ reason }) => {
            await broadcast.mutateAsync({ mode: "all", reason });
          }}
        />
      </div>
    </div>
  );
}
