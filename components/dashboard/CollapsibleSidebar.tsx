"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { PanelLeft, PanelLeftClose } from "lucide-react";

import { cn } from "@/utils/tailwind";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Skeleton } from "@/components/ui/skeleton";
import { IntentPrefetchLink } from "@/components/dashboard/IntentPrefetchLink";
import { isActiveRoute } from "@/components/dashboard/route-active";
import {
  DelayedLinkPendingIcon,
  PendingNavProvider,
  usePendingNav,
  usePendingNavContext,
} from "@/components/dashboard/PendingNav";
import type { NavBadge, NavItem } from "@/lib/dashboard/nav/types";

export interface CollapsibleSidebarItem extends NavItem {
  /** Resolved from the shell's badge map; hidden when 0/undefined. */
  badge?: NavBadge;
}

/**
 * A labelled cluster of nav items. Omitting `label` renders a headerless top
 * cluster. Labels are plain captions, never toggles (#1527).
 */
export interface CollapsibleSidebarGroup {
  label?: string;
  items: CollapsibleSidebarItem[];
}

/** "99+" cap; null hides the pill, as for a badge that is only a dot. */
export function formatNavBadge(count: NavBadge): string | null {
  if (!count || count === "dot" || count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

/** A badge with no number: red dot for the eye, "unread" for a screen reader. */
export function NavBadgeDot({ className }: Readonly<{ className?: string }>) {
  return (
    <span className={cn("h-2 w-2 shrink-0 rounded-full bg-red-600", className)}>
      <span className="sr-only"> unread</span>
    </span>
  );
}

const SidebarCollapsedContext = createContext(false);

/** Lets header/footer slot content render its icon-only form. */
export function useSidebarCollapsed(): boolean {
  return useContext(SidebarCollapsedContext);
}

// ── Persisted collapse (#1527: it never survived a reload) ────────────────
const COLLAPSE_EVENT = "fw:sidebar-collapse";
// In-memory mirror so the toggle still works where localStorage throws.
const collapseMemory = new Map<string, boolean>();

function subscribeCollapse(notify: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key) collapseMemory.delete(event.key);
    notify();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(COLLAPSE_EVENT, notify);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(COLLAPSE_EVENT, notify);
  };
}

function readCollapsed(key: string): boolean {
  const remembered = collapseMemory.get(key);
  if (remembered !== undefined) return remembered;
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/**
 * The shell owns the collapse state (#1527): the toggle lives in the header,
 * the sidebar only renders it.
 */
export function usePersistedCollapse(
  key: string,
): [boolean, (next: boolean) => void] {
  const collapsed = useSyncExternalStore(
    subscribeCollapse,
    () => readCollapsed(key),
    () => false,
  );
  const setCollapsed = useCallback(
    (next: boolean) => {
      collapseMemory.set(key, next);
      try {
        window.localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Private mode / quota: the in-memory mirror still applies.
      }
      window.dispatchEvent(new Event(COLLAPSE_EVENT));
    },
    [key],
  );
  return [collapsed, setCollapsed];
}

// ── Header toggle + Ctrl/⌘ \ shortcut (#1527) ───────────────────────────

/** Typing targets keep the keystroke; the shortcut must not steal it. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** Ctrl/⌘ + \ toggles the rail at md+ (below md the Menu sheet is the nav). */
export function useSidebarShortcut(toggle: () => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "\\" || !(event.metaKey || event.ctrlKey)) return;
      if (event.altKey || event.shiftKey || isEditableTarget(event.target)) {
        return;
      }
      if (!window.matchMedia("(min-width: 768px)").matches) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle]);
}

/** Leftmost header control, before the breadcrumb; hidden below md. */
export function SidebarToggle({
  collapsed,
  onToggle,
}: Readonly<{ collapsed: boolean; onToggle: () => void }>) {
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggle}
            aria-label={label}
            aria-expanded={!collapsed}
            aria-keyshortcuts={"Control+\\ Meta+\\"}
            className="hidden h-8 w-8 shrink-0 text-zinc-500 hover:text-zinc-900 md:inline-flex dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            {collapsed ? (
              <PanelLeft className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {collapsed ? label : `${label} (Ctrl/⌘ \\)`}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── Nav rows (shared by the sidebar and the mobile Menu sheet) ────────────

interface SidebarNavLinkProps {
  item: CollapsibleSidebarItem;
  basePath: string;
  pathname: string;
  collapsed?: boolean;
  /** Pointer-sized rows for the desktop rail; the phone sheet keeps 40px touch rows. */
  dense?: boolean;
  onNavigate?: () => void;
}

export function SidebarNavLink({
  item,
  basePath,
  pathname,
  collapsed = false,
  dense = false,
  onNavigate,
}: Readonly<SidebarNavLinkProps>) {
  const nav = usePendingNavContext();
  const href = `${basePath}/${item.path}`;
  const active = isActiveRoute(nav?.shownKey ?? pathname, basePath, item.path);
  const badge = formatNavBadge(item.badge);
  const dot = item.badge === "dot";
  const link = (
    <IntentPrefetchLink
      href={href}
      onClick={(event) => {
        onNavigate?.();
        if (nav && !active) nav.onNavClick(href)(event);
      }}
      aria-label={collapsed ? `${item.name}${dot ? " unread" : ""}` : undefined}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center font-medium transition-colors",
        dense
          ? "min-h-8 gap-2.5 rounded-md px-2.5 py-1.5 text-[13px]"
          : "gap-3 rounded-lg px-3 py-2.5 text-sm",
        collapsed && "justify-center",
        active
          ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
          : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100",
      )}
    >
      <DelayedLinkPendingIcon
        Icon={item.icon}
        className={dense ? "h-4 w-4 shrink-0" : undefined}
        onSettled={nav ? () => nav.settle(href) : undefined}
      />
      {collapsed ? (
        <span className="sr-only">{item.name}</span>
      ) : (
        <span className="min-w-0 flex-1 truncate">{item.name}</span>
      )}
      {dot && (
        <NavBadgeDot
          className={collapsed ? "absolute right-1.5 top-1.5" : "ml-auto"}
        />
      )}
      {badge &&
        (collapsed ? (
          <span
            className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-red-600"
            aria-hidden
          />
        ) : (
          <span className="ml-auto min-w-[18px] shrink-0 rounded-full bg-red-700 px-1.5 py-0.5 text-center text-[10px] font-semibold leading-none text-white">
            {badge}
            <span className="sr-only">
              {item.badgeKey === "requests" ? " to answer" : " new"}
            </span>
          </span>
        ))}
    </IntentPrefetchLink>
  );
  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right">
        {item.name}
        {badge ? ` (${badge})` : ""}
        {dot && " (unread)"}
      </TooltipContent>
    </Tooltip>
  );
}

interface SidebarNavGroupsProps {
  groups: CollapsibleSidebarGroup[];
  basePath: string;
  pathname: string;
  collapsed?: boolean;
  dense?: boolean;
  onNavigate?: () => void;
}

/** Grouped nav under plain section captions (hidden in icon-only mode). */
export function SidebarNavGroups({
  groups,
  basePath,
  pathname,
  collapsed = false,
  dense = false,
  onNavigate,
}: Readonly<SidebarNavGroupsProps>) {
  return (
    <TooltipProvider delayDuration={0}>
      <div className={dense ? "space-y-2" : "space-y-3"}>
        {groups.map((group, gi) => (
          <div key={group.label ?? `__group_${gi}`}>
            {!collapsed && group.label && (
              <p
                className={cn(
                  "text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400",
                  dense ? "px-2.5 pb-1 pt-2" : "px-3 pb-1 pt-3",
                )}
              >
                {group.label}
              </p>
            )}
            <ul className={dense ? "space-y-0.5" : "space-y-1"}>
              {group.items.map((item) => (
                <li key={item.path}>
                  <SidebarNavLink
                    item={item}
                    basePath={basePath}
                    pathname={pathname}
                    collapsed={collapsed}
                    dense={dense}
                    onNavigate={onNavigate}
                  />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </TooltipProvider>
  );
}

export interface CollapsibleSidebarProps {
  groups: CollapsibleSidebarGroup[];
  /** Prepended to every item path. */
  basePath: string;
  pathname: string;
  /** Top slot — the ContextSwitcher (#1527 Q1). */
  header?: ReactNode;
  /** Under the header: the Find entry point (#1527). */
  find?: ReactNode;
  /** From the shell's `usePersistedCollapse`; the toggle is in the header. */
  collapsed: boolean;
  className?: string;
}

/**
 * Desktop sidebar for every dashboard shell. Width animates between `w-56`
 * and `w-14`; slot content reads `useSidebarCollapsed()` to go icon-only.
 */
export function CollapsibleSidebar({
  groups,
  basePath,
  pathname,
  header,
  find,
  collapsed,
  className,
}: Readonly<CollapsibleSidebarProps>) {
  const nav = usePendingNav(pathname);
  return (
    <SidebarCollapsedContext.Provider value={collapsed}>
      <PendingNavProvider value={nav}>
        <aside
          className={cn(
            "flex h-full min-h-0 flex-col overflow-hidden border-r border-border bg-card transition-all duration-300",
            collapsed ? "w-14" : "w-56",
            className,
          )}
        >
          {/* h-14 pixel-matches the DashboardContextBar so the borders meet. */}
          <div className="flex h-14 shrink-0 items-center border-b border-border px-2">
            <div className="w-full min-w-0">{header}</div>
          </div>

          {find && (
            <div
              className={cn(
                "shrink-0 pt-3",
                collapsed ? "flex justify-center" : "px-2.5",
              )}
            >
              {find}
            </div>
          )}

          <nav
            aria-label="Dashboard"
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2.5 py-3"
          >
            <SidebarNavGroups
              groups={groups}
              basePath={basePath}
              pathname={pathname}
              collapsed={collapsed}
              dense
            />
          </nav>
        </aside>
      </PendingNavProvider>
    </SidebarCollapsedContext.Provider>
  );
}

/**
 * Loading skeleton matching the shell's footprint. Layout fallback only —
 * never inside a segment `loading.tsx` whose parent already renders a shell
 * (that nests a second `h-screen-maintenance` viewport).
 */
export function CollapsibleSidebarSkeleton() {
  return (
    <div className="flex h-screen-maintenance overflow-hidden bg-zinc-50 pt-[var(--announcement-bar-height,0px)] dark:bg-zinc-950">
      {/* Hidden below md, like the real sidebar (#1527). */}
      <aside className="hidden h-full w-56 border-r border-border bg-card p-4 md:block">
        <Skeleton className="mb-6 h-8 w-32" />
        <div className="space-y-2">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <Skeleton key={i} className="h-8 w-full rounded-md" />
          ))}
        </div>
      </aside>
      <main className="relative min-h-0 flex-1 p-4 sm:p-6 lg:p-8">
        <Skeleton className="mb-4 h-8 w-64" />
        <Skeleton className="h-48 w-full rounded-xl" />
      </main>
    </div>
  );
}
