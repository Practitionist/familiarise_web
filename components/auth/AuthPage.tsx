"use client";

import Link from "next/link";
import { useEffect, useRef, type ReactNode } from "react";

import { AUTH_H1, AUTH_H2 } from "@/components/auth/auth-styles";
import { cn } from "@/utils/tailwind";

export function AuthLogo() {
  return (
    <Link
      href="/"
      className="inline-flex min-h-11 items-center text-xl font-bold tracking-[-0.03em] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-current lg:text-[1.625rem]"
    >
      Familiarise
    </Link>
  );
}

/** The sign-in pages have no site navigation, so the logo is the way home. */
export function AuthHeader({ className }: Readonly<{ className?: string }>) {
  return (
    <header className={cn("border-b border-zinc-200", className)}>
      <div className="flex min-h-16 items-center px-4 md:px-8 lg:min-h-20 xl:px-12">
        <AuthLogo />
      </div>
    </header>
  );
}

/**
 * The smaller sign-in pages: the one thing to do, and what to know beside it.
 * A new title means the page now shows a result, so its heading takes focus.
 */
export function AuthTaskPage({
  title,
  lead,
  know,
  children,
}: Readonly<{
  title: string;
  lead?: ReactNode;
  know?: readonly (readonly [string, string])[];
  children?: ReactNode;
}>) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownTitleRef = useRef(title);
  useEffect(() => {
    if (shownTitleRef.current === title) return;
    shownTitleRef.current = title;
    headingRef.current?.focus();
  }, [title]);

  return (
    <>
      <AuthHeader />
      <main className="grid w-full items-start gap-10 px-4 pb-16 pt-8 md:px-8 md:pt-14 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-[6vw] xl:px-12">
        <div className="min-w-0">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className={cn(AUTH_H1, "outline-none")}
          >
            {title}
          </h1>
          {lead && (
            <p className="mt-4 max-w-[34em] break-words text-lg">{lead}</p>
          )}
          <div className="mt-7 max-w-[36rem] space-y-5">{children}</div>
        </div>
        {know && (
          <aside
            aria-labelledby="good-to-know"
            className="max-w-[36rem] rounded-2xl border border-zinc-200 bg-zinc-50 p-5 md:p-6 lg:max-w-none"
          >
            <h2 id="good-to-know" className={cn(AUTH_H2, "mb-4")}>
              Good to know
            </h2>
            <dl className="divide-y divide-zinc-200 border-t border-zinc-200">
              {know.map(([term, detail]) => (
                <div key={term} className="py-3.5">
                  <dt className="font-bold">{term}</dt>
                  <dd className="mt-0.5">{detail}</dd>
                </div>
              ))}
            </dl>
          </aside>
        )}
      </main>
    </>
  );
}
