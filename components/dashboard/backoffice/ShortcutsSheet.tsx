"use client";

import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";

export interface Shortcut {
  /** The key as printed on it: "j", "Enter", "/". */
  keys: string;
  does: string;
}

/** The short list of keys a queue answers to, opened with `?`. */
export function ShortcutsSheet({
  open,
  onOpenChange,
  shortcuts,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shortcuts: readonly Shortcut[];
}>) {
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-sm">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Keyboard shortcuts</ResponsiveModalTitle>
        </ResponsiveModalHeader>
        <dl className="space-y-2 text-sm">
          {shortcuts.map((shortcut) => (
            <div
              key={shortcut.keys}
              className="flex items-center justify-between gap-4"
            >
              <dt className="text-muted-foreground">{shortcut.does}</dt>
              <dd>
                <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                  {shortcut.keys}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}
