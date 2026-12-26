"use client";

/**
 * Settings › Connect your systems: the addresses we send messages to, and one
 * connection's own page (`?connection=<id>`). An owner makes new secrets,
 * deletes, and decides who hears about members.
 */
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField, Tick } from "@/components/dashboard/form/fields";
import { More, Note, Refreshing } from "@/components/dashboard/form/parts";
import { KeyValueList } from "@/components/dashboard/Section";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { orgSettingsHref } from "@/lib/dashboard/org-settings-sections";
import {
  carriesMemberData,
  type OutboundWebhookEvent,
} from "@/lib/enterprise/outbound-webhooks/event-types";
import { OUTBOX_DELIVERED, OUTBOX_PARKED } from "@/lib/outbox/status";
import type { Tone } from "@/lib/ui/tone";
import { counted } from "../billing/billing-words";
import { ZonedDay } from "../billing/ZonedDay";
import { useOrgRole } from "../useOrgRole";
import { FormDialog } from "./parts";

const connectionSchema = z.object({
  id: z.string(),
  url: z.string(),
  status: z.enum(["ACTIVE", "PAUSED", "DISABLED"]),
  eventSubscriptions: z.array(z.string()),
  failureCount: z.number(),
  lastSuccessAt: z.string().nullable(),
  lastFailureAt: z.string().nullable(),
  createdAt: z.string(),
});
type Connection = z.output<typeof connectionSchema>;
export const connectionsSchema = z.object({ data: z.array(connectionSchema) });
/** The secret comes back once, when it is made; it is never read again. */
const withSecret = z.object({ endpoint: z.object({ secret: z.string() }) });

const messagesSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      eventType: z.string(),
      status: z.string(),
      httpStatusCode: z.number().nullable(),
      attempts: z.number(),
      createdAt: z.string(),
    }),
  ),
  meta: z.object({ total: z.number(), page: z.number(), perPage: z.number() }),
});

export const connectionsKey = (orgId: string) => ["org-webhooks", orgId];

/** One choice may stand for two events that only make sense together. */
export const CHOICES: {
  label: string;
  short: string;
  events: OutboundWebhookEvent[];
}[] = [
  {
    label: "Someone joins or leaves",
    short: "someone joins or leaves",
    events: ["member.added", "member.removed"],
  },
  {
    label: "Someone is added to a program",
    short: "someone is added to a program",
    events: ["program.assigned"],
  },
  {
    label: "An invoice is sent",
    short: "invoice sent",
    events: ["invoice.issued"],
  },
  {
    label: "An invoice is paid",
    short: "invoice paid",
    events: ["invoice.paid"],
  },
  {
    label: "A payout arrives or fails",
    short: "payout arrives or fails",
    events: ["payout.completed", "payout.failed"],
  },
  {
    label: "A contract is signed",
    short: "contract signed",
    events: ["contract.signed"],
  },
];

const EVENT: Record<string, string> = {
  "member.added": "Someone joined",
  "member.removed": "Someone left",
  "program.assigned": "Someone was added to a program",
  "invoice.issued": "Invoice sent",
  "invoice.paid": "Invoice paid",
  "payout.completed": "Payout arrived",
  "payout.failed": "Payout failed",
  "contract.signed": "Contract signed",
} satisfies Record<OutboundWebhookEvent, string>;

const has = (choice: (typeof CHOICES)[number], events: readonly string[]) =>
  choice.events.some((e) => events.includes(e));

function whatWeSend(events: readonly string[]): string {
  const words = CHOICES.filter((c) => has(c, events)).map((c) => c.short);
  const text = words.join(", ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "Nothing";
}

/** The events to save: an untouched choice keeps exactly what was stored for it. */
export function chosenEvents(
  ticked: ReadonlySet<string>,
  was: readonly string[],
): string[] {
  return CHOICES.flatMap((c) => {
    if (!ticked.has(c.label)) return [];
    return has(c, was) ? c.events.filter((e) => was.includes(e)) : c.events;
  });
}

function standing(c: Connection): { label: string; tone: Tone } {
  if (c.status === "PAUSED") return { label: "Paused", tone: "neutral" };
  if (c.status === "DISABLED") return { label: "Stopped", tone: "critical" };
  return c.failureCount > 0
    ? { label: "Needs a look", tone: "critical" }
    : { label: "Working", tone: "success" };
}

const MESSAGE: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: "Waiting to go", tone: "info" },
  IN_FLIGHT: { label: "Sending", tone: "info" },
  RETRY: { label: "Trying again", tone: "caution" },
  SENT: { label: "Arrived", tone: "success" },
  FAILED: { label: "Didn’t arrive", tone: "critical" },
  DEAD_LETTER: { label: "Didn’t arrive", tone: "critical" },
};
/** What the send-again route takes: a message that arrived, or that we gave up on. */
const SENDS_AGAIN = new Set<string>([...OUTBOX_DELIVERED, ...OUTBOX_PARKED]);

/** Connects a system, or changes what a connected one is told. */
function ConnectDialog({
  orgId,
  connection,
  onSecret,
  onClose,
}: Readonly<{
  orgId: string;
  connection: Connection | null;
  onSecret: (secret: string) => void;
  onClose: () => void;
}>) {
  const { can } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const members = can("webhooks.subscribe.memberEvents");
  const was = connection?.eventSubscriptions ?? [];
  const [url, setUrl] = useState(connection?.url ?? "");
  const [ticked, setTicked] = useState<ReadonlySet<string>>(
    () => new Set(CHOICES.filter((c) => has(c, was)).map((c) => c.label)),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const eventSubscriptions = chosenEvents(ticked, was);
      const address = url.trim();
      if (!connection) {
        const answer = await sendJson(orgApi(orgId, "webhooks"), "POST", {
          url: address,
          eventSubscriptions,
        });
        onSecret(withSecret.parse(answer).endpoint.secret);
        return;
      }
      await sendJson(orgApi(orgId, `webhooks/${connection.id}`), "PATCH", {
        ...(address !== connection.url && { url: address }),
        eventSubscriptions,
      });
      toast({ title: "Saved" });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: connectionsKey(orgId) });
      onClose();
    },
    onError: (error) => setProblem(refusalText(error)),
  });
  return (
    <FormDialog
      title={connection ? "Choose what we send" : "Connect a system"}
      description="Tell us where to send messages, and which ones."
      submitLabel={connection ? "Save" : "Connect it"}
      pendingLabel="Saving…"
      isPending={save.isPending}
      problem={problem}
      onSubmit={() => {
        if (!url.trim().startsWith("https://")) {
          setProblem("Enter an address that starts with https://.");
          return;
        }
        if (ticked.size === 0) {
          setProblem("Choose at least one thing to be told about.");
          return;
        }
        setProblem(null);
        save.mutate();
      }}
      onClose={onClose}
    >
      <TextField
        label="Address"
        type="url"
        value={url}
        onChange={setUrl}
        placeholder="https://"
        hint="Whoever looks after your system gives you this."
      />
      <fieldset>
        <legend className="text-sm font-medium">Tell it when</legend>
        {CHOICES.map((c) =>
          members || !carriesMemberData(c.events) ? (
            <Tick
              key={c.label}
              label={c.label}
              checked={ticked.has(c.label)}
              onChange={(on) =>
                setTicked((all) => {
                  const next = new Set(all);
                  if (on) next.add(c.label);
                  else next.delete(c.label);
                  return next;
                })
              }
            />
          ) : (
            <p key={c.label} className="py-2 text-[13px] text-muted-foreground">
              {c.label}: only an owner can choose this.
            </p>
          ),
        )}
      </fieldset>
    </FormDialog>
  );
}

function Secret({
  value,
  onClose,
}: Readonly<{ value: string; onClose: () => void }>) {
  const { toast } = useToast();
  return (
    <Note
      action={
        <div className="flex gap-2">
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() =>
              navigator.clipboard
                .writeText(value)
                .then(() => toast({ title: "Copied" }))
                .catch(() =>
                  toast({
                    title: "Not copied. Select it and copy it by hand.",
                    variant: "destructive",
                  }),
                )
            }
          >
            Copy
          </Button>
          <Button className="min-h-10" onClick={onClose}>
            I’ve saved it
          </Button>
        </div>
      }
    >
      <strong className="font-semibold">
        Copy this secret now. We show it once.
      </strong>{" "}
      Your system uses it to check that a message is really from us.
      <code className="mt-2 block select-all break-all rounded-md bg-card px-2 py-1 text-[13px] text-foreground">
        {value}
      </code>
    </Note>
  );
}

function Messages({
  orgId,
  connection,
}: Readonly<{ orgId: string; connection: Connection }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [page, setPage] = useState(1);
  const key = ["org-webhook-deliveries", orgId, connection.id];
  const messages = useQuery({
    queryKey: [...key, page],
    queryFn: () =>
      getJson(
        orgApi(
          orgId,
          `webhooks/${connection.id}/deliveries?page=${page}&perPage=20`,
        ),
        messagesSchema,
      ),
    placeholderData: keepPreviousData,
  });
  const again = useMutation({
    mutationFn: (id: string) =>
      sendJson(
        orgApi(orgId, `webhooks/${connection.id}/deliveries/${id}/redeliver`),
        "POST",
      ),
    onSuccess: async () => {
      toast({ title: "We’ll send it again in a moment" });
      await queryClient.invalidateQueries({ queryKey: key });
    },
    onError: (error) =>
      toast({
        title: "Not sent",
        description: refusalText(error),
        variant: "destructive",
      }),
  });
  const { data } = messages;
  let body: ReactNode;
  if (messages.isError && !data) {
    body = (
      <ErrorState
        title="We couldn’t load the messages"
        onRetry={() => void messages.refetch()}
      />
    );
  } else if (!data) {
    body = <PanelRowsSkeleton titled={false} />;
  } else if (data.data.length === 0) {
    body = (
      <EmptyState
        className="px-5"
        title="Nothing sent yet"
        description="Each message we send to this address shows here."
      />
    );
  } else {
    body = (
      <>
        <Refreshing when={messages.isPlaceholderData}>
          <PanelRows>
            {data.data.map((m) => {
              const name = EVENT[m.eventType] ?? "Message";
              return (
                <PanelRow
                  key={m.id}
                  title={name}
                  detail={
                    <>
                      <ZonedDay at={m.createdAt} withTime />
                      {m.attempts > 1 && ` · tried ${m.attempts} times`}
                      {m.httpStatusCode !== null &&
                        m.httpStatusCode >= 400 &&
                        ` · your system answered ${m.httpStatusCode}`}
                    </>
                  }
                  status={
                    <StatusBadge
                      withDot
                      {...(MESSAGE[m.status] ?? {
                        label: "Waiting to go",
                        tone: "info",
                      })}
                    />
                  }
                  actions={
                    SENDS_AGAIN.has(m.status) &&
                    m.status !== "SENT" &&
                    connection.status === "ACTIVE" && (
                      <Button
                        variant="outline"
                        className="min-h-10"
                        aria-label={`Send “${name}” again`}
                        disabled={again.isPending}
                        onClick={() => again.mutate(m.id)}
                      >
                        Send again
                      </Button>
                    )
                  }
                />
              );
            })}
          </PanelRows>
        </Refreshing>
        {data.meta.total > data.meta.perPage && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={data.meta.page}
            pageSize={data.meta.perPage}
            total={data.meta.total}
            onPageChange={setPage}
          />
        )}
      </>
    );
  }
  return <Panel title="Messages sent">{body}</Panel>;
}

function OneConnection({
  orgId,
  connection,
  onSecret,
}: Readonly<{
  orgId: string;
  connection: Connection;
  onSecret: (secret: string) => void;
}>) {
  const { can } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const router = useRouter();
  const { toast } = useToast();
  const [open, setOpen] = useState<"edit" | "secret" | "delete" | null>(null);
  const path = orgApi(orgId, `webhooks/${connection.id}`);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: connectionsKey(orgId) });
  // Whoever changes an address that hears about members decides where their data goes.
  const mayChange =
    can("webhooks.subscribe.memberEvents") ||
    !carriesMemberData(connection.eventSubscriptions);
  const running = connection.status === "ACTIVE";
  const run = useMutation({
    mutationFn: () =>
      sendJson(path, "PATCH", { status: running ? "PAUSED" : "ACTIVE" }),
    onSuccess: async () => {
      toast({ title: running ? "Paused" : "Sending again" });
      await refresh();
    },
    onError: (error) =>
      toast({
        title: "Not changed",
        description: refusalText(error),
        variant: "destructive",
      }),
  });
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      return await work();
    } catch (error) {
      throw new Error(refusalText(error));
    }
  };
  return (
    <>
      <Panel
        title={
          <span className="[overflow-wrap:anywhere]">{connection.url}</span>
        }
        action={
          <More
            label="More for this connection"
            items={[
              ...(mayChange
                ? [
                    {
                      label: "Choose what we send",
                      onSelect: () => setOpen("edit"),
                    },
                    {
                      label: running ? "Pause" : "Start sending again",
                      onSelect: () => run.mutate(),
                    },
                  ]
                : []),
              ...(can("webhooks.rotateSecret")
                ? [{ label: "New secret", onSelect: () => setOpen("secret") }]
                : []),
              ...(can("webhooks.delete")
                ? [
                    {
                      label: "Delete",
                      destructive: true,
                      onSelect: () => setOpen("delete"),
                    },
                  ]
                : []),
            ]}
          />
        }
        padded
      >
        <KeyValueList
          items={[
            {
              label: "Status",
              value: <StatusBadge withDot {...standing(connection)} />,
            },
            {
              label: "We send",
              value: whatWeSend(connection.eventSubscriptions),
            },
            { label: "Added", value: <ZonedDay at={connection.createdAt} /> },
          ]}
        />
        {!mayChange && (
          <p className="mt-3 text-sm text-muted-foreground">
            This one hears about members, so only an owner can change it.
          </p>
        )}
      </Panel>
      <Messages orgId={orgId} connection={connection} />
      {open === "edit" && (
        <ConnectDialog
          orgId={orgId}
          connection={connection}
          onSecret={onSecret}
          onClose={() => setOpen(null)}
        />
      )}
      {open === "secret" && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setOpen(null)}
          title="Make a new secret?"
          description="We show it once. The old one works for 24 more hours, so your system can change over."
          confirmLabel="Make it"
          onConfirm={async () => {
            const answer = await attempt(() =>
              sendJson(`${path}/rotate-secret`, "POST"),
            );
            onSecret(withSecret.parse(answer).endpoint.secret);
            await refresh();
          }}
        />
      )}
      {open === "delete" && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setOpen(null)}
          title="Delete this connection?"
          description={`We stop sending to ${connection.url} now. This can’t be undone.`}
          confirmLabel="Delete"
          tone="destructive"
          onConfirm={async () => {
            await attempt(() => sendJson(path, "DELETE"));
            toast({ title: "Deleted" });
            router.replace(orgSettingsHref(orgId, "webhooks"));
            await refresh();
          }}
        />
      )}
    </>
  );
}

function lastSent(c: Connection): ReactNode {
  if (c.failureCount > 0) {
    return ` · ${counted(c.failureCount, "message")} didn’t arrive`;
  }
  return c.lastSuccessAt ? (
    <>
      {" "}
      · last sent <ZonedDay at={c.lastSuccessAt} withTime />
    </>
  ) : (
    " · nothing sent yet"
  );
}

export function WebhooksPanel({ orgId }: Readonly<{ orgId: string }>) {
  const chosen = useSearchParams().get("connection");
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const base = orgSettingsHref(orgId, "webhooks");
  const connections = useQuery({
    queryKey: connectionsKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "webhooks"), connectionsSchema),
  });
  const rows = connections.data?.data;
  const one = rows?.find((c) => c.id === chosen);

  let body: ReactNode;
  if (connections.isError && !rows) {
    body = (
      <ErrorState
        title="We couldn’t load your connections"
        description="They still work. Check your connection and try again."
        onRetry={() => void connections.refetch()}
      />
    );
  } else if (!rows) {
    body = <PanelRowsSkeleton />;
  } else if (one) {
    body = (
      <>
        <Link
          href={base}
          className="inline-flex min-h-10 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          All connections
        </Link>
        <OneConnection orgId={orgId} connection={one} onSecret={setSecret} />
      </>
    );
  } else {
    body = (
      <>
        <p className="text-sm text-muted-foreground">
          We send a message to your system’s address when something happens.
          Someone technical sets this up.
        </p>
        <Panel
          title="Connected"
          count={rows.length > 0 ? rows.length : undefined}
          action={
            <Button
              variant="ghost"
              className="min-h-10"
              onClick={() => setAdding(true)}
            >
              Add one
            </Button>
          }
        >
          {rows.length === 0 ? (
            <EmptyState
              className="px-5"
              title="Nothing connected yet"
              description="Connect your people or accounts software, and it hears about changes here by itself."
            />
          ) : (
            <PanelRows>
              {rows.map((c) => (
                <LinkRow
                  key={c.id}
                  href={`${base}?connection=${c.id}`}
                  title={c.url}
                  detail={
                    <>
                      {whatWeSend(c.eventSubscriptions)}
                      {lastSent(c)}
                    </>
                  }
                >
                  <StatusBadge withDot {...standing(c)} />
                </LinkRow>
              ))}
            </PanelRows>
          )}
        </Panel>
        {adding && (
          <ConnectDialog
            orgId={orgId}
            connection={null}
            onSecret={setSecret}
            onClose={() => setAdding(false)}
          />
        )}
      </>
    );
  }
  return (
    <div className="space-y-6">
      {secret && <Secret value={secret} onClose={() => setSecret(null)} />}
      {body}
    </div>
  );
}
