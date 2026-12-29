"use client";

import { NewsletterMailingListMemberSource } from "@prisma/client";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";

import { TextField } from "@/components/dashboard/form/fields";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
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
  const left = [
    counted.skippedNoConsent > 0 &&
      `${people(counted.skippedNoConsent)} didn’t agree to marketing`,
    counted.skippedSuppressed > 0 &&
      `${people(counted.skippedSuppressed)} can’t get our emails`,
    counted.skippedHeld > 0 &&
      `${people(counted.skippedHeld)} held back by our email settings`,
  ].filter(Boolean);
  const matching = `${people(counted.matching)} on the list ${counted.matching === 1 ? "matches" : "match"}`;
  return left.length > 0
    ? `${matching}. Left out: ${left.join(", ")}.`
    : `${matching}.`;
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
              "Our email settings may hold back your address, or the send failed.",
            variant: "destructive",
          };
        }
        return { title: "Test sent to you", description: "Check your inbox." };
      }
      const result = await postBroadcast(body, campaignQueuedSchema);
      if (result.alreadyQueued !== undefined) {
        return {
          title: "They already have it",
          description: `${people(result.alreadyQueued)} already have this message. Send it to everyone to reach the rest.`,
        };
      }
      return {
        title: "The newsletter is on its way",
        description: `${people(result.queued)} will get it over the next minutes. You can follow it under Sent.`,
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
    <>
      <Panel title="Who gets it">
        <div className="space-y-4 p-4 sm:p-5">
          <NewsletterAudience
            sources={sources}
            role={role}
            tags={tagsDraft}
            onSourcesChange={setSources}
            onRoleChange={setRole}
            onTagsChange={setTagsDraft}
            onTagsCommit={() => setTags(tagsDraft)}
          />
          <div
            className="space-y-1 border-t border-border pt-4 text-sm"
            aria-live="polite"
          >
            <p className="font-medium">
              {describeAudience(audience)}
              {countReady && `: ${people(sendable)} will get it`}
              {!countReady && !counted.isError && ": counting who gets it…"}
            </p>
            {countReady && counted.data && (
              <p className="text-muted-foreground">
                {skippedLine(counted.data)}
              </p>
            )}
            {counted.isError && (
              <p role="alert" className="text-rose-700">
                We couldn’t count who gets it, so you can’t send yet.
              </p>
            )}
          </div>
        </div>
      </Panel>

      <Panel title="The message">
        <div className="grid gap-6 p-4 sm:p-5 lg:grid-cols-2">
          <div className="space-y-4">
            <TextField
              id="newsletter-subject"
              label="Subject"
              value={subject}
              onChange={setSubject}
              maxLength={200}
            />
            <div className="space-y-1.5">
              <Label htmlFor="newsletter-body">Text, as HTML</Label>
              <Textarea
                id="newsletter-body"
                value={htmlBody}
                onChange={(event) => setHtmlBody(event.target.value)}
                placeholder="<p>Hello…</p>"
                rows={16}
                aria-describedby="newsletter-body-note"
                className="font-mono text-sm"
              />
              <p
                id="newsletter-body-note"
                className="text-[13px] text-muted-foreground"
              >
                We add the line that lets people leave the list.
              </p>
            </div>
          </div>
          <NewsletterPreview subject={subject} htmlBody={htmlBody} />
        </div>
        <div className="flex flex-wrap items-end justify-between gap-4 border-t border-border p-4 sm:p-5">
          <Button
            variant="outline"
            className="min-h-10"
            disabled={broadcast.isPending || !messageReady}
            onClick={sendTest}
          >
            Send me a test
          </Button>
          <div className="flex flex-wrap items-end gap-3">
            <TextField
              id="newsletter-warmup"
              label="Try it on a few first"
              type="number"
              min={1}
              value={String(warmupLimit)}
              onChange={(value) =>
                setWarmupLimit(Math.max(1, Number(value) || 1))
              }
              className="w-36"
            />
            <ConfirmDialog
              trigger={
                <Button
                  variant="outline"
                  className="min-h-10"
                  disabled={listSendOff}
                >
                  Send to the first {warmupCount}
                </Button>
              }
              title={`Send to ${people(warmupCount)}?`}
              description={`“${subject.trim()}” goes to the ${people(warmupCount)} who joined the list most recently, within minutes. When you send it to everyone later, they don’t get it twice.`}
              warning="An email can’t be taken back."
              confirmLabel={`Send to ${people(warmupCount)}`}
              requireReason={{}}
              onConfirm={async ({ reason }) => {
                await broadcast.mutateAsync({ mode: "warmup", reason });
              }}
            />
            <ConfirmDialog
              trigger={
                <Button className="min-h-10" disabled={listSendOff}>
                  {broadcast.isPending
                    ? "Sending…"
                    : `Send to all ${sendable.toLocaleString("en-IN")}`}
                </Button>
              }
              title={`Send to ${people(sendable)}?`}
              description={`“${subject.trim()}” goes to: ${describeAudience(audience)}. Anyone who already has it is left out.`}
              warning="An email can’t be taken back."
              confirmLabel={`Send to ${people(sendable)}`}
              requireReason={{}}
              onConfirm={async ({ reason }) => {
                await broadcast.mutateAsync({ mode: "all", reason });
              }}
            />
          </div>
        </div>
      </Panel>

      <NewsletterCampaigns />
    </>
  );
}
