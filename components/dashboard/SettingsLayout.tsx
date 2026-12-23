"use client";

import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, type MouseEvent, type ReactNode } from "react";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

// Field errors link inputs to their validation message with aria-describedby.
export { FieldError, invalidProps } from "@/components/ui/field-error";

export interface SettingsNavSection {
  key: string;
  label: string;
  href: string;
  /** Replaces the page description while this section is open. */
  description?: string;
  /** `false` hides the section, e.g. when a permission is missing. */
  show?: boolean;
  icon?: LucideIcon;
}

export interface SettingsNavGroup {
  title: string;
  sections: SettingsNavSection[];
}

export interface SettingsLayoutProps {
  title: string;
  description?: string;
  groups: SettingsNavGroup[];
  /** The hub root; with no section open it shows the section list. */
  basePath: string;
  children: ReactNode;
}

/** The pending key for the hub root, which has no section of its own. */
const HUB_KEY = "settings-hub";

function isActive(section: SettingsNavSection, pathname: string) {
  return pathname === section.href || pathname.startsWith(`${section.href}/`);
}

/** Settings sections stay in a grouped hub; individual forms use back navigation. */
function SectionList({
  groups,
  onNavClick,
}: Readonly<{
  groups: SettingsNavGroup[];
  onNavClick: (key: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
}>) {
  return (
    <div className="space-y-6">
      {groups.map((group) => (
        <section key={group.title}>
          <h2 className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {group.title}
          </h2>
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {group.sections.map((section) => {
              const Icon = section.icon;
              return (
                <li key={section.key}>
                  <Link
                    href={section.href}
                    onClick={onNavClick(section.key)}
                    className="flex min-h-12 items-center gap-3 px-4 py-3 text-sm transition-colors hover:bg-muted/50"
                  >
                    {Icon && (
                      <Icon
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-foreground">
                        {section.label}
                      </span>
                      {section.description && (
                        <span className="mt-0.5 block text-xs text-muted-foreground">
                          {section.description}
                        </span>
                      )}
                    </span>
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/**
 * One URL per settings form, with a grouped hub and a full-width detail page.
 * A click on a section or the back link shows its page header and a skeleton at
 * once; the navigation and the server render are unchanged.
 */
export function SettingsLayout({
  title,
  description,
  groups,
  basePath,
  children,
}: Readonly<SettingsLayoutProps>) {
  const pathname = usePathname();
  const visible = groups
    .map((g) => ({
      ...g,
      sections: g.sections.filter((s) => s.show !== false),
    }))
    .filter((g) => g.sections.length > 0);
  const current = visible
    .flatMap((g) => g.sections)
    .find((s) => isActive(s, pathname));
  const { shownKey, isPending, onNavClick } = usePendingNav(
    current?.key ?? HUB_KEY,
  );
  const shown = visible
    .flatMap((g) => g.sections)
    .find((s) => s.key === shownKey);

  // The hub page renders nothing, so its loading fallback must not show under the hub.
  if (!shown) {
    return (
      <div className="max-w-3xl">
        <PageHeader title={title} description={description} />
        <nav aria-label={`${title} sections`}>
          <SectionList groups={visible} onNavClick={onNavClick} />
        </nav>
      </div>
    );
  }

  return (
    <div className="max-w-3xl">
      <Link
        href={basePath}
        onClick={onNavClick(HUB_KEY)}
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden />
        {title}
      </Link>
      <PageHeader
        title={shown.label}
        description={shown.description ?? description}
      />
      <PendingSwap
        isPending={isPending}
        fallback={<PanelSkeleton variant="form" />}
      >
        {children}
      </PendingSwap>
    </div>
  );
}

export interface SettingsSaveBarProps {
  isSaving: boolean;
  onReset: () => void;
  /**
   * With dirty tracking the bar sticks to the bottom and shows only while the
   * form differs from what is saved. Left undefined, it renders inline and
   * always, as the old SettingsFormActions did.
   */
  isDirty?: boolean;
  /** For a long form: the bar is always there and sticks to the bottom. */
  pinned?: boolean;
  /** With `pinned`, whether there is anything to save. */
  unsaved?: boolean;
  saveLabel?: string;
  resetLabel?: string;
  /** Why the form cannot save yet; disables Save and is shown beside it. */
  saveBlockedReason?: string | null;
}

/** Reset + Save for a settings form; place it inside the `<form>`. */
export function SettingsSaveBar({
  isSaving,
  onReset,
  isDirty,
  pinned = false,
  unsaved = false,
  saveLabel = "Save changes",
  resetLabel = "Reset",
  saveBlockedReason,
}: Readonly<SettingsSaveBarProps>) {
  const blockedId = useId();
  if (isDirty === false) return null;
  const tracked = isDirty === true;
  return (
    <div
      className={cn(
        "flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-end",
        (tracked || pinned) &&
          "sticky bottom-0 z-10 rounded-lg border border-border bg-background/95 p-3 shadow-sm backdrop-blur supports-[backdrop-filter]:bg-background/80",
      )}
    >
      {(tracked || (pinned && unsaved)) && !saveBlockedReason && (
        <p
          className="text-sm text-muted-foreground sm:mr-auto"
          aria-live="polite"
        >
          You have unsaved changes
        </p>
      )}
      {saveBlockedReason && (
        <p
          id={blockedId}
          className="text-sm text-muted-foreground sm:mr-auto"
          aria-live="polite"
        >
          {saveBlockedReason}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        className="w-full sm:w-auto"
        onClick={onReset}
        disabled={isSaving}
      >
        {resetLabel}
      </Button>
      <Button
        type="submit"
        className="w-full sm:w-auto sm:min-w-[160px]"
        disabled={isSaving || Boolean(saveBlockedReason)}
        aria-describedby={saveBlockedReason ? blockedId : undefined}
      >
        {isSaving && (
          <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
        )}
        {saveLabel}
      </Button>
    </div>
  );
}
