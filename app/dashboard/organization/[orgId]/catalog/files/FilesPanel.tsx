"use client";

/**
 * Offerings › Files: every file, or one offering's, where they are added,
 * renamed, put in order, replaced and removed.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { SelectField } from "@/components/dashboard/form/fields";
import { More } from "@/components/dashboard/form/parts";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { MaterialsManager } from "@/components/offerings/editor/MaterialsManager";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { refusalText, sendJson } from "@/lib/dashboard/org-commerce/request";
import { formatFileSize } from "@/lib/documents/document-utils";
import { getMaterialViewerUrl } from "@/lib/documents/urls";
import { withQuery } from "@/lib/navigation/with-query";
import type { MaterialPlanKind } from "@/lib/plans/material-client";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { FormDialog } from "../../settings/parts";
import { KIND_WORDS } from "../offering-words";
import { OfferingsHeader } from "../OfferingsHeader";

export interface OrgFile {
  id: string;
  name: string;
  size: number;
  addedAt: string;
  offering: string | null;
  /** "Whole offering", or the session and group it belongs to. */
  scope: string;
}

export interface OrgPlan {
  id: string;
  title: string;
  kind: MaterialPlanKind;
}

const EVERY = "all";
const WHOLE = "Whole offering";
const planLabel = (p: OrgPlan) => `${p.title} (${KIND_WORDS[p.kind].one})`;

function ChooseOffering({
  plans,
  onChoose,
  onClose,
}: Readonly<{
  plans: OrgPlan[];
  onChoose: (planId: string) => void;
  onClose: () => void;
}>) {
  const [planId, setPlanId] = useState("");
  return (
    <FormDialog
      title="Add files"
      description="Choose the offering they belong to. Everyone on it can open them."
      submitLabel="Continue"
      pendingLabel="Opening…"
      isPending={false}
      canSubmit={planId !== ""}
      problem={null}
      onSubmit={() => onChoose(planId)}
      onClose={onClose}
    >
      <SelectField
        label="Offering"
        placeholder="Choose an offering"
        value={planId}
        onChange={setPlanId}
        options={plans.map((p) => ({ value: p.id, label: planLabel(p) }))}
      />
    </FormDialog>
  );
}

function FileRows({
  files,
  onRemove,
}: Readonly<{ files: OrgFile[]; onRemove: (file: OrgFile) => void }>) {
  const format = useZonedFormat();
  return (
    <PanelRows>
      {files.map((f) => (
        <PanelRow
          key={f.id}
          title={f.name}
          detail={[
            f.offering ?? "An offering that’s gone",
            f.scope !== WHOLE && f.scope,
            formatFileSize(f.size),
            format(f.addedAt, "d MMMM yyyy"),
          ]
            .filter(Boolean)
            .join(" · ")}
          actions={
            <>
              <Button asChild variant="outline" className="min-h-10">
                <a
                  href={getMaterialViewerUrl(f.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open ${f.name} in a new tab`}
                >
                  Open
                </a>
              </Button>
              <More
                label={`More for ${f.name}`}
                items={[
                  {
                    label: "Remove",
                    destructive: true,
                    onSelect: () => onRemove(f),
                  },
                ]}
              />
            </>
          }
        />
      ))}
    </PanelRows>
  );
}

export function FilesPanel({
  orgId,
  sellsProducts,
  plans,
  chosen,
  files,
  total,
  page,
  pageSize,
}: Readonly<{
  orgId: string;
  sellsProducts: boolean;
  plans: OrgPlan[];
  /** The offering whose files are open; null lists every one's. */
  chosen: OrgPlan | null;
  files: OrgFile[];
  total: number;
  page: number;
  pageSize: number;
}>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<OrgFile | null>(null);
  const base = `/dashboard/organization/${orgId}/catalog/files`;
  const show = (planId: string) =>
    router.push(withQuery(base, planId === EVERY ? {} : { planId }));

  return (
    <>
      <OfferingsHeader
        orgId={orgId}
        current="files"
        canAdd
        sellsProducts={sellsProducts}
      />
      <DashboardContent>
        <Panel
          title={chosen ? chosen.title : "Files"}
          count={chosen ? undefined : total}
          action={
            !chosen &&
            plans.length > 0 && (
              <Button
                variant="ghost"
                className="min-h-10"
                onClick={() => setAdding(true)}
              >
                Add files
              </Button>
            )
          }
        >
          {plans.length > 0 && (
            <FilterBar
              className="border-b border-border px-4 py-3 sm:px-5"
              selects={[
                {
                  key: "planId",
                  label: "Offering",
                  value: chosen?.id ?? EVERY,
                  onChange: show,
                  options: [
                    { value: EVERY, label: "Every offering" },
                    ...plans.map((p) => ({
                      value: p.id,
                      label: planLabel(p),
                    })),
                  ],
                },
              ]}
            />
          )}
          {chosen && (
            <div className="p-4 sm:p-5">
              <MaterialsManager
                // A fresh manager for each offering, so where files go never carries over.
                key={`${chosen.kind}:${chosen.id}`}
                kind={chosen.kind}
                planId={chosen.id}
                onChanged={() => {
                  void queryClient.invalidateQueries({
                    queryKey: ["offering-materials"],
                  });
                  router.refresh();
                }}
              />
            </div>
          )}
          {!chosen && total === 0 && (
            <EmptyState
              className="px-5"
              title="No files yet"
              description={
                plans.length > 0
                  ? "Slides, notes and exercises you add for learners show here."
                  : "Add a webinar or class first, then the files that go with it."
              }
            />
          )}
          {!chosen && total > 0 && (
            <FileRows files={files} onRemove={setRemoving} />
          )}
          {!chosen && total > pageSize && (
            <TablePagination
              className="border-t border-border px-4 py-3 sm:px-5"
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={(p) =>
                router.push(withQuery(base, p > 1 ? { page: String(p) } : {}))
              }
            />
          )}
        </Panel>
        {sellsProducts && (
          <p className="text-sm text-muted-foreground">
            A product’s files are on the product’s own page.
          </p>
        )}
      </DashboardContent>
      {adding && (
        <ChooseOffering
          plans={plans}
          onClose={() => setAdding(false)}
          onChoose={(planId) => {
            setAdding(false);
            show(planId);
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name}?`}
        description={`People on ${removing?.offering ?? "this offering"} can’t open it any more. This can’t be undone.`}
        confirmLabel="Remove"
        cancelLabel="Keep it"
        tone="destructive"
        onConfirm={async () => {
          if (!removing) return;
          try {
            await sendJson(
              `/api/plans/materials/${encodeURIComponent(removing.id)}`,
              "DELETE",
            );
          } catch (error) {
            throw new Error(refusalText(error));
          }
          // A list opened earlier is kept and never read again on return.
          queryClient.removeQueries({ queryKey: ["offering-materials"] });
          toast({ title: "File removed" });
          router.refresh();
        }}
      />
    </>
  );
}
