import { safeReturnTo } from "@/lib/navigation/safe-path";

/**
 * Where to go once maintenance ends. The edge rewrites a page to the
 * maintenance screen without changing its address, so null means reload. A
 * visitor at `/maintenance` itself is sent to `?next=`, a path on this site.
 */
export function returnPath({
  pathname,
  search,
}: Readonly<{ pathname: string; search: string }>): string | null {
  if (pathname !== "/maintenance") return null;
  const next = safeReturnTo(
    new URLSearchParams(search).get("next") ?? undefined,
    "/",
  );
  return next.split(/[?#]/)[0] === "/maintenance" ? "/" : next;
}
