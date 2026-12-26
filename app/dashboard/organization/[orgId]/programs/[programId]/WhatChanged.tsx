"use client";

/** The activity log's rows about one program, the replacement of another one included. */
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";

const audit = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      description: z.string(),
      createdAt: z.string(),
      actor: z
        .object({ user: z.object({ name: z.string().nullable() }).nullable() })
        .nullable(),
    }),
  ),
});

export function WhatChanged({
  orgId,
  programId,
}: Readonly<{ orgId: string; programId: string }>) {
  const changes = useQuery({
    queryKey: ["org-programs", orgId, programId, "changes"],
    queryFn: () =>
      getJson(orgApi(orgId, `audit?limit=5&programId=${programId}`), audit),
  });
  const rows = changes.data?.rows;
  if (rows?.length === 0) return null;
  return (
    <Panel
      title="What changed"
      action={
        <PanelLink href={`/dashboard/organization/${orgId}/audit`}>
          Activity log
        </PanelLink>
      }
    >
      {changes.isError && !rows ? (
        <ErrorState
          title="Couldn’t load the changes"
          onRetry={() => void changes.refetch()}
        />
      ) : (
        <PanelRows>
          {rows?.map((row) => (
            <li
              key={row.id}
              className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:px-5"
            >
              <span className="min-w-0 flex-1 basis-60 break-words">
                {row.description}
                {row.actor?.user?.name && (
                  <span className="text-muted-foreground">
                    {" "}
                    · {row.actor.user.name}
                  </span>
                )}
              </span>
              <span className="text-[13px] text-muted-foreground">
                {longDay(row.createdAt)}
              </span>
            </li>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}
