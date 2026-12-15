import Link from "next/link";

import type { MetricsEnvironment } from "@/lib/backoffice/job-run-metrics";
import { cn } from "@/utils/tailwind";

/** Links that reload System health on another deploy's runs; the database is shared, the run rows are not. */
export function RunEnvironmentFilter({
  environment,
  environments,
}: Readonly<{
  environment: MetricsEnvironment;
  environments: readonly MetricsEnvironment[];
}>) {
  return (
    <nav className="flex items-center gap-1 text-xs" aria-label="Runs from">
      {environments.map((env) => (
        <Link
          key={env}
          href={{ query: { env } }}
          aria-current={env === environment ? "page" : undefined}
          className={cn(
            "rounded-md px-2 py-1",
            env === environment
              ? "bg-muted font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {env}
        </Link>
      ))}
    </nav>
  );
}
