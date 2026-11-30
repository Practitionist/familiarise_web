import Link from "next/link";

/** `base?query&page=n`, keeping every filter; page 1 drops the page number. */
export function listPageHref(
  base: string,
  query: Readonly<Record<string, string | undefined>>,
  page: number,
  param = "page",
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value) params.set(key, value);
  }
  if (page > 1) params.set(param, String(page));
  const text = params.toString();
  return text ? `${base}?${text}` : base;
}

/** "Page 2 of 5 · 230 in all" with Previous and Next links that keep the filters; `param` names the page number. */
export function ListPager({
  base,
  query,
  page,
  total,
  pageSize,
  param,
}: Readonly<{
  base: string;
  query: Readonly<Record<string, string | undefined>>;
  page: number;
  total: number;
  pageSize: number;
  param?: string;
}>) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <nav
      aria-label="Pages"
      className="mt-4 flex items-center justify-between text-sm"
    >
      <span className="text-muted-foreground">
        Page {page} of {pages} · {total} in all
      </span>
      <span className="flex gap-4">
        {page > 1 ? (
          <Link
            href={listPageHref(base, query, Math.min(page - 1, pages), param)}
            className="underline"
          >
            Previous
          </Link>
        ) : null}
        {page < pages ? (
          <Link
            href={listPageHref(base, query, page + 1, param)}
            className="underline"
          >
            Next
          </Link>
        ) : null}
      </span>
    </nav>
  );
}
