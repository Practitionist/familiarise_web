"use client";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import type { User360ErrorIssue } from "@/lib/backoffice/user-360-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";

import { useUser360Section } from "./useUser360Section";

function levelTone(level: string | undefined): Tone {
  if (level === "fatal" || level === "error") return "critical";
  return level === "warning" ? "warning" : "neutral";
}

const COLUMNS: ResponsiveColumn<User360ErrorIssue>[] = [
  {
    key: "issue",
    header: "Issue",
    primary: true,
    cell: (i) => (
      <a
        href={i.permalink}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium underline-offset-4 hover:underline"
      >
        {i.shortId} · {i.title}
      </a>
    ),
  },
  { key: "culprit", header: "Where", cell: (i) => i.culprit ?? "—" },
  {
    key: "level",
    header: "Level",
    cell: (i) => (
      <StatusBadge
        label={humanizeEnum(i.level ?? "error")}
        tone={levelTone(i.level)}
      />
    ),
  },
  {
    key: "lastSeen",
    header: "Last seen",
    cell: (i) => <OperatorTime value={i.lastSeen} />,
  },
];

/** The unresolved errors this person hit in the last 14 days, read when the dialog opens. */
export function ErrorsDialog({
  userId,
  open,
  onOpenChange,
}: Readonly<{
  userId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}>) {
  const errors = useUser360Section(userId, "errors", { enabled: open });
  const configured = errors.data?.configured ?? true;
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-3xl">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Errors they hit</ResponsiveModalTitle>
          <ResponsiveModalDescription>
            Unresolved errors from the last 14 days.
          </ResponsiveModalDescription>
        </ResponsiveModalHeader>
        {configured ? (
          <ResponsiveTable<User360ErrorIssue>
            columns={COLUMNS}
            rows={errors.data?.issues ?? []}
            getRowId={(i) => i.shortId}
            isLoading={errors.isPending}
            error={errors.isError}
            onRetry={() => void errors.refetch()}
            empty={<EmptyState title="No unresolved errors" />}
          />
        ) : (
          <EmptyState title="Error lookup is not set up" />
        )}
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
