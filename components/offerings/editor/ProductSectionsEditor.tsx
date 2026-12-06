"use client";

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { DIGITAL_PRODUCT_MAX_SECTIONS } from "@/lib/digital-products/constants";
import type {
  ProductSectionTitleBody,
  ReorderProductSectionsBody,
} from "@/schemas/digital-products";
import type { OwnedProductSection } from "./load-offering";
import { call } from "./ProductUploadItem";

const TITLE_MAX = 120;

const sectionsPath = (productId: string, rest = "") =>
  `/api/digital-products/${encodeURIComponent(productId)}/sections${rest}`;

/** One section's card: its title, which saves when changed, its order arrows and delete. */
function SectionCard({
  section,
  first,
  last,
  busy,
  onRename,
  onMove,
  onDelete,
}: Readonly<{
  section: OwnedProductSection;
  first: boolean;
  last: boolean;
  busy: boolean;
  onRename: (title: string) => void;
  onMove: (delta: -1 | 1) => void;
  onDelete: () => void;
}>) {
  const [title, setTitle] = useState(section.title);
  const trimmed = title.trim();
  const changed = trimmed.length > 0 && trimmed !== section.title;
  return (
    <li className="flex items-center gap-2 rounded-lg border p-3">
      <Input
        aria-label={`Title of ${section.title}`}
        value={title}
        maxLength={TITLE_MAX}
        disabled={busy}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          // Enter saves this title and never reaches the offering editor's form.
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (changed && !busy) onRename(trimmed);
        }}
        className="h-8 min-w-0 flex-1"
      />
      {changed && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8"
          disabled={busy}
          onClick={() => onRename(trimmed)}
        >
          Save
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 w-7 p-0"
        aria-label={`Move section ${section.title} up`}
        disabled={busy || first}
        onClick={() => onMove(-1)}
      >
        <ArrowUp className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 w-7 p-0"
        aria-label={`Move section ${section.title} down`}
        disabled={busy || last}
        onClick={() => onMove(1)}
      >
        <ArrowDown className="h-3.5 w-3.5" aria-hidden />
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 w-7 p-0 text-destructive"
        aria-label={`Delete section ${section.title}`}
        disabled={busy}
        onClick={onDelete}
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden />
      </Button>
    </li>
  );
}

/**
 * Add, rename, reorder and delete the titled sections a product's files are
 * grouped under for buyers. Every change refetches the owner's product read.
 */
export function ProductSectionsEditor({
  productId,
  sections,
  onChanged,
}: Readonly<{
  productId: string;
  /** In their order. */
  sections: OwnedProductSection[];
  onChanged: () => Promise<unknown>;
}>) {
  const { toast } = useToast();
  const [newTitle, setNewTitle] = useState("");
  const [deleting, setDeleting] = useState<OwnedProductSection | null>(null);

  const fail = (error: unknown) => {
    toast({
      title: "Couldn't update the sections",
      description: error instanceof Error ? error.message : "Please try again.",
      variant: "destructive",
    });
    void onChanged();
  };
  const send = (url: string, method: string, body?: object) =>
    call(url, {
      method,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  // Each write stays pending through its read-back, so no control acts on stale sections.
  const add = useMutation({
    mutationFn: (body: ProductSectionTitleBody) =>
      send(sectionsPath(productId), "POST", body),
    onSuccess: () => {
      setNewTitle("");
      return onChanged();
    },
    onError: fail,
  });
  const rename = useMutation({
    mutationFn: ({ id, body }: { id: string; body: ProductSectionTitleBody }) =>
      send(
        sectionsPath(productId, `/${encodeURIComponent(id)}`),
        "PATCH",
        body,
      ),
    onSuccess: () => onChanged(),
    onError: fail,
  });
  const reorder = useMutation({
    mutationFn: (body: ReorderProductSectionsBody) =>
      send(sectionsPath(productId, "/reorder"), "POST", body),
    onSuccess: () => onChanged(),
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      send(sectionsPath(productId, `/${encodeURIComponent(id)}`), "DELETE"),
    onSuccess: () => {
      toast({ title: "Section deleted" });
      return onChanged();
    },
    onError: fail,
  });

  const busy =
    add.isPending || rename.isPending || reorder.isPending || remove.isPending;
  const full = sections.length >= DIGITAL_PRODUCT_MAX_SECTIONS;
  const trimmed = newTitle.trim();
  const canAdd = !busy && !full && trimmed.length > 0;
  const addSection = () => {
    if (canAdd) add.mutate({ title: trimmed });
  };
  const move = (index: number, delta: -1 | 1) => {
    const ids = sections.map((s) => s.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    reorder.mutate({ sectionIds: ids });
  };

  return (
    <section aria-labelledby="product-sections" className="space-y-2">
      <h3 id="product-sections" className="text-sm font-medium">
        Sections
      </h3>
      <p className="text-xs text-muted-foreground">
        Group files under headings buyers see, such as &quot;Week 1&quot;. Pick
        a file&apos;s section on its row. Empty sections are hidden from buyers.
      </p>
      {sections.length > 0 && (
        <ul className="space-y-2">
          {sections.map((section, index) => (
            <SectionCard
              key={`${section.id}:${section.title}`}
              section={section}
              first={index === 0}
              last={index === sections.length - 1}
              busy={busy}
              onRename={(title) =>
                rename.mutate({ id: section.id, body: { title } })
              }
              onMove={(delta) => move(index, delta)}
              onDelete={() => setDeleting(section)}
            />
          ))}
        </ul>
      )}
      {/* Not a form: the Files slot already sits inside the offering editor's form. */}
      <div className="flex items-center gap-2">
        <Input
          aria-label="New section title"
          placeholder={full ? "Section limit reached" : "New section title"}
          value={newTitle}
          maxLength={TITLE_MAX}
          disabled={full || busy}
          onChange={(e) => setNewTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            addSection();
          }}
          className="h-8 min-w-0 flex-1"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8"
          disabled={!canAdd}
          onClick={addSection}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Add section
        </Button>
      </div>

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its files stay in the product and are listed under no section.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) remove.mutate(deleting.id);
                setDeleting(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
