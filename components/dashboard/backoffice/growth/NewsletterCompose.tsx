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
  campaignQueuedSchema,
  testSendResultSchema,
  type AudiencePreview,
} from "@/lib/backoffice/people-list-schemas";
import { settledSendable } from "@/lib/newsletter/broadcast-audience";

import { EVERYONE, NewsletterAudience } from "./NewsletterAudience";
import {
  CAMPAIGNS_QUERY_KEY,
  NewsletterCampaigns,
} from "./NewsletterCampaigns";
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
    mutationFn: async ({
      mode,
      reason,
    }: {
      mode: SendMode;
      reason?: string;
    }): Promise<{
      title: string;
      description: string;
      variant?: "destructive";
    }> => {
      const body = broadcastSendBody({
        mode,
        subject,
        htmlBody,
        reason,
        audience,
        warmupLimit,
      });
      if (mode === "test") {
        const result = await postBroadcast(body, testSendResultSchema);
        if (result.sent === 0) {
          return {
            title: "The test was not sent",
            description:
              "Your address may be suppressed or held before launch, or the send failed.",
            variant: "destructive",
          };
        }
        return { title: "Test sent to you", description: "Check your inbox." };
      }
      const result = await postBroadcast(body, campaignQueuedSchema);
      if (result.alreadyQueued !== undefined) {
        return {
          title: "Already warmed up",
          description: `${people(result.alreadyQueued)} already have this message. Send it to everyone to reach the rest.`,
        };
      }
      return {
        title: "Newsletter queued",
        description: `${people(result.queued)} queued. The email job sends it over its next runs; progress shows under Campaigns.`,
      };
    },
    onSuccess: (toastCopy, { mode }) => {
      toast(toastCopy);
      if (mode === "test") return;
      void queryClient.invalidateQueries({ queryKey: ["admin-newsletter"] });
      void queryClient.invalidateQueries({ queryKey: CAMPAIGNS_QUERY_KEY });
      // The full send that follows a warm-up needs the same message.
      if (mode === "warmup") return;
      setSubject("");
      setHtmlBody("");
    },
  });

  // Null while the count is stale, loading or failed; a send to the list stays off until it settles.
  const settled = settledSendable(counted);
  const sendable = settled ?? 0;
  const countReady = settled !== null;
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
              value={warmupLimit}
              onChange={(event) =>
                setWarmupLimit(Math.max(1, Number(event.target.value) || 1))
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
            description={`"${subject.trim()}" is queued now for the ${people(warmupCount)} in this audience who confirmed most recently, and the email job sends it within minutes. A later full send of the same message skips them. An email cannot be recalled.`}
            confirmLabel="Send warm-up"
            requireReason={{ label: "Reason" }}
            onConfirm={async ({ reason }) => {
              await broadcast.mutateAsync({ mode: "warmup", reason });
            }}
          />
        </div>

        <ConfirmDialog
          trigger={
            <Button disabled={listSendOff}>
              <Send className="mr-2 h-4 w-4" />
              {broadcast.isPending ? "Queueing…" : "Send newsletter"}
            </Button>
          }
          title={`Send to ${people(sendable)}?`}
          description={`"${subject.trim()}" is queued now for: ${describeAudience(audience)}, and the email job sends it over its next runs. Anyone it already reached is skipped. An email cannot be recalled.`}
          confirmLabel="Send newsletter"
          requireReason={{ label: "Reason" }}
          onConfirm={async ({ reason }) => {
            await broadcast.mutateAsync({ mode: "all", reason });
          }}
        />
      </div>

      <NewsletterCampaigns />
    </div>
  );
}
