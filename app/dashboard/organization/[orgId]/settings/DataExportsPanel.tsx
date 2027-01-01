"use client";

/** Settings › Download your data: a file of people, or of money, for whoever may read each. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";
import { z } from "zod";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import {
  dataExportKindsFor,
  type DataExportKind,
} from "@/lib/enterprise/data-export-kinds";
import type { Tone } from "@/lib/ui/tone";
import { ZonedDay } from "../billing/ZonedDay";
import { useOrgRole } from "../useOrgRole";

const filesSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["PEOPLE", "FINANCE", "FULL"]),
      status: z.enum(["PENDING", "PROCESSING", "READY", "FAILED", "EXPIRED"]),
      fileSizeBytes: z.coerce.number().nullable(),
      expiresAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});
type DataFile = z.output<typeof filesSchema>["data"][number];
const linkSchema = z.object({ url: z.string().url() });

const KIND: Record<DataFile["kind"], { title: string; detail: string }> = {
  PEOPLE: { title: "People", detail: "Members and the activity log" },
  FINANCE: {
    title: "Money",
    detail: "Contracts, programs, invoices, earnings and payouts",
  },
  FULL: { title: "Everything", detail: "People and money" },
};

const STATUS: Record<DataFile["status"], { label: string; tone: Tone }> = {
  PENDING: { label: "Being prepared", tone: "info" },
  PROCESSING: { label: "Being prepared", tone: "info" },
  READY: { label: "Ready", tone: "success" },
  FAILED: { label: "Didn’t work", tone: "critical" },
  EXPIRED: { label: "Deleted", tone: "neutral" },
};

const working = (f: DataFile) =>
  f.status === "PENDING" || f.status === "PROCESSING";

function sizeLabel(bytes: number): string {
  const kb = bytes / 1024;
  return kb < 1024
    ? `${Math.max(1, Math.round(kb))} KB`
    : `${(kb / 1024).toFixed(1)} MB`;
}

function about(f: DataFile): ReactNode {
  if (f.status === "READY") {
    return (
      <>
        {f.fileSizeBytes !== null && `${sizeLabel(f.fileSizeBytes)} · `}
        {f.expiresAt ? (
          <>
            deleted on <ZonedDay at={f.expiresAt} />
          </>
        ) : (
          "kept for 7 days"
        )}
      </>
    );
  }
  if (f.status === "FAILED") {
    return "Ask for it again tomorrow, or write to us if you need it sooner.";
  }
  return (
    <>
      Asked for on <ZonedDay at={f.createdAt} withTime />
    </>
  );
}

const POLL_MS = 15_000;

export function DataExportsPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { role } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const key = ["org-data-exports", orgId];
  const files = useQuery({
    queryKey: key,
    queryFn: () => getJson(orgApi(orgId, "data-exports"), filesSchema),
    refetchInterval: (q) =>
      q.state.data?.data.some(working) ? POLL_MS : false,
  });
  const refused = (title: string) => (error: unknown) =>
    toast({ title, description: refusalText(error), variant: "destructive" });
  const ask = useMutation({
    mutationFn: (kind: DataExportKind) =>
      sendJson(orgApi(orgId, "data-exports"), "POST", { kind }),
    onSuccess: async () => {
      toast({ title: "We’ll email you when it’s ready" });
      await queryClient.invalidateQueries({ queryKey: key });
    },
    onError: refused("Not asked for"),
  });
  const download = useMutation({
    mutationFn: async (id: string) =>
      linkSchema.parse(
        await sendJson(orgApi(orgId, `data-exports/${id}/download`), "GET"),
      ),
    // The browser may show the file rather than save it, so the page stays open.
    onSuccess: ({ url }) => {
      window.open(url, "_blank", "noopener");
    },
    onError: refused("Not downloaded"),
  });
  const list = files.data?.data ?? [];
  let body: ReactNode;
  if (files.isError && !files.data) {
    body = (
      <ErrorState
        title="We couldn’t load your files"
        onRetry={() => void files.refetch()}
      />
    );
  } else if (!files.data) {
    body = <PanelRowsSkeleton titled={false} />;
  } else if (list.length === 0) {
    body = (
      <EmptyState
        className="px-5"
        title="No files yet"
        description="Ask for one above. We email you when it’s ready."
      />
    );
  } else {
    body = (
      <PanelRows>
        {list.map((f) => (
          <PanelRow
            key={f.id}
            title={KIND[f.kind].title}
            detail={about(f)}
            status={<StatusBadge withDot {...STATUS[f.status]} />}
            actions={
              f.status === "READY" && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  aria-label={`Download ${KIND[f.kind].title}`}
                  disabled={download.isPending}
                  onClick={() => download.mutate(f.id)}
                >
                  Download
                </Button>
              )
            }
          />
        ))}
      </PanelRows>
    );
  }
  return (
    <div className="space-y-6">
      <Panel title="Ask for a file">
        <PanelRows>
          {dataExportKindsFor(role).map((kind) => (
            <PanelRow
              key={kind}
              {...KIND[kind]}
              actions={
                <Button
                  variant="outline"
                  className="min-h-10"
                  aria-label={`Prepare it: ${KIND[kind].title}`}
                  disabled={
                    ask.isPending ||
                    list.some((f) => f.kind === kind && working(f))
                  }
                  onClick={() => ask.mutate(kind)}
                >
                  Prepare it
                </Button>
              }
            />
          ))}
        </PanelRows>
      </Panel>
      <Panel title="Your files">{body}</Panel>
      <p className="text-sm text-muted-foreground">
        You can ask for each file once a day. A file is kept for 7 days.{" "}
        <Link
          href="/support/getting-started/age-consent-delete-data"
          className="font-medium text-foreground underline underline-offset-4"
        >
          How to delete your data
        </Link>
      </p>
    </div>
  );
}
