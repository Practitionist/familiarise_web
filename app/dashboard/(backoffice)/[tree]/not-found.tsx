import { headers } from "next/headers";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import {
  backofficeLandingHref,
  isBackofficeTree,
} from "@/lib/backoffice/capability";

/** Where "back" goes: the landing of the tree the missing path sits in. */
function landingOf(pathname: string | null): { href: string; label: string } {
  const tree = pathname?.split("/")[2] ?? "";
  if (!isBackofficeTree(tree)) {
    // No path to read (a dotted path skips the middleware): the role router decides.
    return { href: "/dashboard", label: "Back to the back office" };
  }
  return {
    href: backofficeLandingHref({ tree }),
    label: tree === "admin" ? "Back to Home" : "Back to the Support inbox",
  };
}

/**
 * An unknown back-office path, rendered inside the operator shell by the
 * tree's own boundary. A server component with no client hooks, so the server
 * and the browser print the same page; the shell already owns the page's <main>.
 */
export default async function BackofficeNotFound() {
  // A not-found boundary receives no params; the middleware stamps the path.
  const { href, label } = landingOf((await headers()).get("x-pathname"));
  return (
    <div className="mx-auto flex min-h-[50vh] max-w-md flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold text-foreground">Page not found</h1>
      <p className="text-sm text-muted-foreground">
        This back-office page does not exist.
      </p>
      <Button asChild variant="outline">
        <Link href={href}>{label}</Link>
      </Button>
    </div>
  );
}
