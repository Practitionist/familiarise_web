"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Megaphone, Plus } from "lucide-react";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader, PanelHeader } from "@/components/dashboard/PageScaffold";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  keepPreviousPageOnly,
  usePageWithinTotal,
} from "@/components/dashboard/shared/paged-list-filters";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useListParams } from "@/hooks/useListParams";
import {
  changeConfirm,
  createAnnouncementBody,
  draftWindow,
  updateAnnouncementBody,
  type AnnouncementDraft,
  type ChangeConfirm,
} from "@/lib/announcements/announcement-draft";
import {
  ANNOUNCEMENT_STATE_BADGE,
  ANNOUNCEMENT_STATES,
  announcementState,
  type AnnouncementState,
} from "@/lib/announcements/announcement-state";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  announcementPageSchema,
  type Announcement,
} from "@/lib/backoffice/people-list-schemas";

import { AnnouncementCard } from "./announcements/AnnouncementCard";
import {
  ANNOUNCEMENTS_API,
  AnnouncementForm,
} from "./announcements/AnnouncementForm";

const PAGE_SIZE = 20;
const QUERY_KEY = "admin-announcements";
const ALL = "all";
const DEFAULT_TAB: AnnouncementState = "live";
const FILTER_KEYS = ["state"] as const;

type AnnouncementTab = AnnouncementState | typeof ALL;
const tabParam = z.enum([...ANNOUNCEMENT_STATES, ALL]).catch(DEFAULT_TAB);

const TABS: { value: AnnouncementTab; label: string }[] = [
  ...ANNOUNCEMENT_STATES.map((state) => ({
    value: state,
    label: ANNOUNCEMENT_STATE_BADGE[state].label,
  })),
  { value: ALL, label: "All" },
];

const EMPTY_TITLE: Record<AnnouncementTab, string> = {
  live: "No banner is showing right now",
  scheduled: "No announcements are scheduled",
  draft: "No drafts",
  ended: "No announcements have ended",
  all: "No announcements yet",
};

const errorSchema = z.object({ error: z.string() });

async function fetchAnnouncements(tab: AnnouncementTab, page: number) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(PAGE_SIZE),
  });
  if (tab !== ALL) params.set("state", tab);
  return readListBody(
    await fetch(`${ANNOUNCEMENTS_API}/manage?${params}`),
    announcementPageSchema,
    "Could not load announcements.",
  );
}

/** A create (no id) or an edit; a refusal throws with the route's own words. */
async function sendAnnouncement(input: {
  id: string | null;
  body: Record<string, unknown>;
}): Promise<void> {
  const response = await fetch(
    input.id ? `${ANNOUNCEMENTS_API}/${input.id}` : ANNOUNCEMENTS_API,
    {
      method: input.id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input.body),
    },
  );
  if (response.ok) return;
  const refusal = errorSchema.safeParse(
    await response.json().catch(() => null),
  );
  throw new Error(
    refusal.success ? refusal.data.error : "The announcement was not saved.",
  );
}

async function deleteAnnouncement(id: string): Promise<void> {
  const response = await fetch(`${ANNOUNCEMENTS_API}/${id}`, {
    method: "DELETE",
  });
  // Shown inside the confirm dialog, which stays open.
  if (!response.ok) throw new Error("The announcement was not deleted.");
}

/** A change waiting on its confirmation. */
interface PendingChange {
  ask: ChangeConfirm;
  run: () => Promise<void>;
}

/** The list's one state at a time: loading, failed, empty or the cards. */
function AnnouncementList({
  tab,
  isLoading,
  isError,
  onRetry,
  announcements,
  onEdit,
  onToggle,
  onDelete,
}: Readonly<{
  tab: AnnouncementTab;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  announcements: Announcement[];
  onEdit: (announcement: Announcement) => void;
  onToggle: (announcement: Announcement) => void;
  onDelete: (announcement: Announcement) => Promise<void>;
}>) {
  if (isLoading) {
    return (
      <output aria-busy="true" className="block space-y-4">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </output>
    );
  }
  if (isError) {
    return (
      <ErrorState title="Announcements could not load" onRetry={onRetry} />
    );
  }
  if (announcements.length === 0) {
    return <EmptyState icon={Megaphone} title={EMPTY_TITLE[tab]} />;
  }
  const now = new Date();
  return (
    <div className="space-y-4">
      {announcements.map((announcement) => (
        <AnnouncementCard
          key={announcement.id}
          announcement={announcement}
          state={announcementState(announcement, now)}
          onEdit={() => onEdit(announcement)}
          onToggle={() => onToggle(announcement)}
          onDelete={() => onDelete(announcement)}
        />
      ))}
    </div>
  );
}

/** The site banner's announcements by state, with one form to create or edit one. */
export function AnnouncementsPage({
  embedded = false,
}: Readonly<{
  /** Inside a tab of a page that already has the title. */
  embedded?: boolean;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const tab = tabParam.parse(list.filters.state ?? DEFAULT_TAB);
  const { page, setPage } = list;
  // The row being edited, "new" for a new one, null while the form is closed.
  const [editing, setEditing] = useState<Announcement | "new" | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingChange | null>(null);

  const listKey = [QUERY_KEY, tab, page] as const;
  const query = useQuery({
    queryKey: listKey,
    queryFn: () => fetchAnnouncements(tab, page),
    placeholderData: keepPreviousPageOnly(listKey, 2),
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    page,
    setPage,
    query.isPlaceholderData ? undefined : query.data?.total,
    PAGE_SIZE,
  );

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: [QUERY_KEY] });
  const save = useMutation({
    mutationFn: sendAnnouncement,
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: deleteAnnouncement,
    onSuccess: () => {
      void refresh();
      toast({ title: "Announcement deleted" });
    },
  });

  const showTab = (next: AnnouncementTab) =>
    list.setFilter("state", next === DEFAULT_TAB ? null : next);
  const closeForm = () => {
    setEditing(null);
    setFormError(null);
  };

  const submitForm = (draft: AnnouncementDraft, postToInbox: boolean) => {
    const before = editing === "new" ? null : editing;
    const after = draftWindow(draft);
    const now = new Date();
    const run = async () => {
      await save.mutateAsync(
        before
          ? { id: before.id, body: updateAnnouncementBody(draft) }
          : { id: null, body: createAnnouncementBody(draft, postToInbox) },
      );
      closeForm();
      toast({
        title: before ? "Announcement updated" : "Announcement created",
      });
      // The saved row may have left this tab; follow it unless every state is listed.
      if (tab !== ALL) showTab(announcementState(after, now));
    };
    setFormError(null);
    const ask = changeConfirm(before, after, now);
    if (ask) setPending({ ask, run });
    else run().catch((error: Error) => setFormError(error.message));
  };

  const toggle = (announcement: Announcement) => {
    const isActive = !announcement.isActive;
    const run = async () => {
      await save.mutateAsync({ id: announcement.id, body: { isActive } });
      toast({
        title: isActive ? "Announcement activated" : "Announcement deactivated",
      });
    };
    const ask = changeConfirm(
      announcement,
      { ...announcement, isActive },
      new Date(),
    );
    if (ask) {
      setPending({ ask, run });
      return;
    }
    run().catch((error: Error) =>
      toast({
        title: "The announcement was not changed",
        description: error.message,
        variant: "destructive",
      }),
    );
  };

  const total = query.data?.total ?? 0;

  return (
    <div className="space-y-6">
      {embedded ? (
        <PanelHeader
          actions={
            <Button onClick={() => setEditing("new")}>
              <Plus className="mr-2 h-4 w-4" />
              New announcement
            </Button>
          }
        />
      ) : (
        <PageHeader
          title="Announcements"
          actions={
            <Button onClick={() => setEditing("new")}>
              <Plus className="mr-2 h-4 w-4" />
              New announcement
            </Button>
          }
        />
      )}
      <Tabs
        value={tab}
        onValueChange={(value) => showTab(tabParam.parse(value))}
      >
        <TabsList>
          {TABS.map((item) => (
            <TabsTrigger key={item.value} value={item.value}>
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="space-y-4">
          <AnnouncementList
            tab={tab}
            isLoading={query.isLoading}
            isError={query.isError}
            onRetry={() => void query.refetch()}
            announcements={query.data?.data ?? []}
            onEdit={setEditing}
            onToggle={toggle}
            onDelete={(announcement) => remove.mutateAsync(announcement.id)}
          />
          {/* Kept mounted on an empty page, so the operator can always page back. */}
          {!query.isError && total > 0 && (
            <TablePagination
              page={query.data?.page ?? page}
              pageSize={query.data?.limit ?? PAGE_SIZE}
              total={total}
              onPageChange={setPage}
            />
          )}
        </TabsContent>
      </Tabs>

      <Dialog
        open={editing !== null}
        onOpenChange={(open) => !open && closeForm()}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          {editing !== null && (
            <AnnouncementForm
              // A fresh form for each announcement opened.
              key={editing === "new" ? "new" : editing.id}
              announcement={editing === "new" ? null : editing}
              pending={save.isPending}
              error={formError}
              onCancel={closeForm}
              onSubmit={submitForm}
            />
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        title={pending?.ask.title ?? ""}
        description={pending?.ask.description}
        confirmLabel={pending?.ask.confirmLabel}
        tone={pending?.ask.tone}
        onConfirm={() => pending?.run()}
      />
    </div>
  );
}
