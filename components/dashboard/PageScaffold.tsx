"use client";

import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/utils/tailwind";

/**
 * PageScaffold — page-scaffold primitives shared by every dashboard role
 * (org, staff, admin, consultant, consultee): the page header, the content
 * flow, and a responsive KPI grid. The chrome around a page is `DashboardShell`.
 */

export interface PageHeaderProps {
  title: ReactNode;
  headingLevel?: 1 | 2;
  description?: ReactNode;
  /** Legacy name for `description`. */
  subtitle?: ReactNode;
  /** Right-aligned at sm+, stacked full-width under the title on mobile. */
  actions?: ReactNode;
  /** A small link above the title, for detail pages. */
  back?: { href: string; label: string };
  /** A line of facts under the description (status badge, dates, ids). */
  meta?: ReactNode;
  /** The way back on a detail page: its list, then the record. Never set on a list page. */
  breadcrumbs?: PageCrumb[];
  className?: string;
}

export interface PageCrumb {
  label: string;
  href?: string;
}

/** One breadcrumb line: each parent a link, the current page plain text. */
export function Breadcrumbs({
  crumbs,
  className,
}: Readonly<{ crumbs: readonly PageCrumb[]; className?: string }>) {
  return (
    <nav aria-label="Breadcrumb" className={className}>
      <ol className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {crumbs.map((crumb, index) => (
          <li key={crumb.label} className="flex min-w-0 items-center gap-2">
            {index > 0 && <span aria-hidden>›</span>}
            {crumb.href ? (
              <Link
                href={crumb.href}
                className="transition-colors hover:text-foreground"
              >
                {crumb.label}
              </Link>
            ) : (
              <span
                aria-current="page"
                className="min-w-0 break-words text-foreground"
              >
                {crumb.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/**
 * The page title block. The shell owns the gutter, so this is only type and
 * spacing.
 */
export function PageHeader({
  title,
  headingLevel = 1,
  description,
  subtitle,
  actions,
  back,
  meta,
  breadcrumbs,
  className,
}: Readonly<PageHeaderProps>) {
  const desc = description ?? subtitle;
  const Heading = headingLevel === 2 ? "h2" : "h1";
  return (
    <header className={cn(headingLevel === 2 ? "mb-4" : "mb-6", className)}>
      {breadcrumbs && breadcrumbs.length > 0 && (
        <Breadcrumbs crumbs={breadcrumbs} className="mb-2" />
      )}
      {back && (
        <Link
          href={back.href}
          className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          {back.label}
        </Link>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <Heading
            className={cn(
              "font-semibold tracking-tight text-foreground",
              headingLevel === 2
                ? "text-base sm:text-lg"
                : "text-xl sm:text-[22px]",
            )}
          >
            {title}
          </Heading>
          {desc && (
            <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
              {desc}
            </p>
          )}
          {meta && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {meta}
            </div>
          )}
        </div>
        {actions && (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:shrink-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end [&>*]:w-full sm:[&>*]:w-auto">
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}

/** The name 68 pages already import; same component as `PageHeader`. */
export const DashboardHeader = PageHeader;

interface PanelHeaderProps {
  description?: string;
  actions?: ReactNode;
}

/**
 * Header for a tab panel, as opposed to a page.
 *
 * When the IA consolidation folded sidebar entries into tabs, the panels kept
 * their old `DashboardHeader` — which renders an `h1`. Inside a tab that reads
 * as a second page title directly under the tab you just clicked. This drops
 * the heading and keeps only what the panel still needs: a line of context and
 * its own actions.
 */
export function PanelHeader({ description, actions }: PanelHeaderProps) {
  if (!description && !actions) return null;

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      {description && (
        <p className="text-sm text-muted-foreground">{description}</p>
      )}
      {actions && (
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:gap-3 sm:shrink-0">
          {actions}
        </div>
      )}
    </div>
  );
}

interface DashboardContentProps {
  children: ReactNode;
  className?: string;
  fullHeight?: boolean;
}

export function DashboardContent({
  children,
  className,
  fullHeight = false,
}: DashboardContentProps) {
  return (
    <div
      // No own padding; the shell owns the gutter.
      className={cn(
        "space-y-6",
        fullHeight && "flex-1 flex flex-col overflow-auto",
        className,
      )}
    >
      {children}
    </div>
  );
}

interface DashboardGridProps {
  children: ReactNode;
  columns?: 1 | 2 | 3 | 4;
  className?: string;
}

export function DashboardGrid({
  children,
  columns = 3,
  className,
}: DashboardGridProps) {
  const gridCols = {
    1: "grid-cols-1",
    2: "grid-cols-1 md:grid-cols-2",
    3: "grid-cols-1 md:grid-cols-2 lg:grid-cols-3",
    4: "grid-cols-1 md:grid-cols-2 lg:grid-cols-4",
  };

  return (
    <div className={cn("grid gap-4 lg:gap-6", gridCols[columns], className)}>
      {children}
    </div>
  );
}
