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
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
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
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import type { Tone } from "@/lib/ui/tone";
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
  /** Where the section stands, shown on its row of a `wide` hub. */
  status?: { label: string; tone: Tone };
}

/** One thing the person has to do in a section, listed above a `wide` hub. */
export interface SettingsNeed {
  sectionKey: string;
  title: string;
  /** The section's name, under the title. */
  section: string;
  action: string;
  href: string;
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
  /** Full-width panels, with statuses and `needs`, in place of the narrow list. */
  wide?: boolean;
  needs?: SettingsNeed[];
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

const stretched =
  "rounded-sm after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";

/** The `wide` hub: what needs doing first, then one panel of section rows per group. */
function SectionPanels({
  title,
  groups,
  needs,
  onNavClick,
}: Readonly<{
  title: string;
  groups: SettingsNavGroup[];
  needs: SettingsNeed[];
  onNavClick: (key: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
}>) {
  return (
    <div className="space-y-6">
      {needs.length > 0 && (
        <Panel title="Needs you" count={needs.length}>
          <PanelRows>
            {needs.map((need) => (
              <PanelRow
                key={need.href}
                title={need.title}
                detail={need.section}
                actions={
                  <Button asChild className="h-10">
                    <Link
                      href={need.href}
                      onClick={onNavClick(need.sectionKey)}
                    >
                      {need.action}
                    </Link>
                  </Button>
                }
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      <nav aria-label={`${title} sections`} className="space-y-6">
        {groups.map((group) => (
          <Panel key={group.title} title={group.title}>
            <PanelRows>
              {group.sections.map((section) => (
                <PanelRow
                  key={section.key}
                  className="relative min-h-16 pr-12 hover:bg-muted/50 sm:pr-12"
                  title={
                    <Link
                      href={section.href}
                      onClick={onNavClick(section.key)}
                      className={stretched}
                    >
                      {section.label}
                    </Link>
                  }
                  detail={section.description}
                  status={
                    <>
                      {section.status && (
                        <StatusBadge {...section.status} withDot />
                      )}
                      <ChevronRight
                        className="absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                        aria-hidden
                      />
                    </>
                  }
                />
              ))}
            </PanelRows>
          </Panel>
        ))}
      </nav>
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
  wide = false,
  needs = [],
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

  const width = wide ? "min-w-0" : "max-w-3xl";

  // The hub page renders nothing, so its loading fallback must not show under the hub.
  if (!shown) {
    return (
      <div className={width}>
        <PageHeader title={title} description={description} />
        {wide ? (
          <SectionPanels
            title={title}
            groups={visible}
            needs={needs}
            onNavClick={onNavClick}
          />
        ) : (
          <nav aria-label={`${title} sections`}>
            <SectionList groups={visible} onNavClick={onNavClick} />
          </nav>
        )}
      </div>
    );
  }

  return (
    <div className={width}>
      <Link
        href={basePath}
        onClick={onNavClick(HUB_KEY)}
        className={cn(
          "mb-3 inline-flex items-center gap-1 rounded-sm text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          wide && "min-h-10",
        )}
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
        fallback={
          wide ? (
            <SettingsBodySkeleton wide />
          ) : (
            <PanelSkeleton variant="form" />
          )
        }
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
   * always.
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
  /** Ask before the person leaves the page while the bar says it is unsaved. */
  guardLeave?: boolean;
}

/** Holds a reload or an in-app link until the person says their changes can go. */
function LeaveGuard({ active }: Readonly<{ active: boolean }>) {
  const { pendingHref, leave, stay } = useLeaveGuard(active);
  return (
    <AlertDialog
      open={pendingHref !== null}
      onOpenChange={(open) => {
        if (!open) stay();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
          <AlertDialogDescription>
            Your changes on this page are not saved. If you leave, they are
            lost.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Stay</AlertDialogCancel>
          <AlertDialogAction onClick={leave}>Leave</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Reset + Save for a settings form; place it inside the `<form>`. */
export function SettingsSaveBar(props: Readonly<SettingsSaveBarProps>) {
  const { guardLeave = false, isDirty, unsaved = false } = props;
  return (
    <>
      {/* Stays mounted while the bar is hidden, so a link held during a save still opens. */}
      {guardLeave && <LeaveGuard active={isDirty === true || unsaved} />}
      <SaveBar {...props} />
    </>
  );
}

function SaveBar({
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
        "flex flex-wrap items-center gap-x-3 gap-y-2 sm:justify-end",
        (tracked || pinned) &&
          "sticky bottom-0 z-10 rounded-lg border border-border bg-background/95 px-3 py-2 shadow-sm sm:py-3 backdrop-blur supports-[backdrop-filter]:bg-background/80",
      )}
    >
      {(tracked || (pinned && unsaved)) && !saveBlockedReason && (
        <p
          className="basis-full text-sm text-muted-foreground sm:mr-auto sm:basis-auto"
          aria-live="polite"
        >
          You have unsaved changes
        </p>
      )}
      {saveBlockedReason && (
        <p
          id={blockedId}
          className="basis-full text-sm text-muted-foreground sm:mr-auto sm:basis-auto"
          aria-live="polite"
        >
          {saveBlockedReason}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        className="min-h-11 sm:min-h-10"
        onClick={onReset}
        disabled={isSaving}
      >
        {resetLabel}
      </Button>
      <Button
        type="submit"
        className="min-h-11 flex-1 sm:min-h-10 sm:min-w-[160px] sm:flex-none"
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
