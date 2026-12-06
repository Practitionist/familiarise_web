"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useSession } from "@/lib/auth-client";
import { parseViaToken } from "@/lib/referrals/attribution-token-shape";

const responseSchema = z.object({
  consultantProfileId: z.string(),
  href: z.string().startsWith("/"),
});

async function fetchExpertShareHref() {
  const res = await fetch("/api/referrals/expert-link");
  if (!res.ok) throw new Error("Failed to load the share link");
  return responseSchema.parse(await res.json());
}

/** The signed-in expert's own share link for their own page; otherwise the plain profile path. */
export function useExpertShareHref(consultantId: string): string {
  const plain = `/explore/experts/${consultantId}`;
  // The link is the signed-in viewer's own, so an operator viewing an expert never asks.
  const ownsPage =
    useSession().data?.user?.consultantProfileId === consultantId;
  const { data } = useQuery({
    queryKey: ["expert-share-href", consultantId],
    enabled: ownsPage,
    queryFn: fetchExpertShareHref,
    staleTime: Infinity,
  });
  return ownsPage && data?.consultantProfileId === consultantId
    ? data.href
    : plain;
}

export type ExpertShareToken =
  | { status: "ready"; via: string; retry: () => void }
  | { status: "loading" | "error"; via: null; retry: () => void };

/**
 * The signed-in expert's own `via` token, with no unsigned stand-in: "loading" until it
 * arrives, "error" when it cannot be had. Shares the cached request with useExpertShareHref.
 */
export function useExpertShareToken(consultantId: string): ExpertShareToken {
  const session = useSession();
  const ownsPage = session.data?.user?.consultantProfileId === consultantId;
  const query = useQuery({
    queryKey: ["expert-share-href", consultantId],
    enabled: ownsPage,
    queryFn: fetchExpertShareHref,
    staleTime: Infinity,
  });
  const retry = () => void query.refetch();
  const href =
    ownsPage && query.data?.consultantProfileId === consultantId
      ? query.data.href
      : null;
  const via = href
    ? parseViaToken(new URLSearchParams(href.split("?")[1] ?? "").get("via"))
    : null;
  if (via) return { status: "ready", via, retry };
  const settled =
    query.isError || query.isSuccess || (!session.isPending && !ownsPage);
  return { status: settled ? "error" : "loading", via: null, retry };
}

/**
 * Appends the expert's signed `?via=<token>` attribution query param from
 * their profile share link onto an individual offering URL so first-time buyer
 * purchases through shared offering links record own-link attribution.
 */
export function appendExpertShareAttribution(
  targetHref: string,
  expertShareHref?: string | null,
): string {
  if (!expertShareHref) return targetHref;
  const qIndex = expertShareHref.indexOf("?");
  if (qIndex === -1) return targetHref;
  const sourceParams = new URLSearchParams(expertShareHref.slice(qIndex + 1));
  const via = sourceParams.get("via");
  if (!via) return targetHref;

  const [basePath, existingQuery = ""] = targetHref.split("?");
  const targetParams = new URLSearchParams(existingQuery);
  if (!targetParams.has("via")) targetParams.set("via", via);
  const qs = targetParams.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}
