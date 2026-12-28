"use client";

import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { useSession } from "@/lib/auth-client";
import { createCheckoutData } from "@/schemas/checkout";

const ClashSchema = z.object({
  startsAt: z.string(),
  endsAt: z.string(),
  own: z.object({
    appointmentId: z.string(),
    startsAt: z.string(),
    endsAt: z.string(),
    isSeat: z.boolean(),
  }),
});
export type ShownClash = z.infer<typeof ClashSchema>;
const AnswerSchema = z.object({ clashes: z.array(ClashSchema) });

const NONE: ShownClash[] = [];

type Item = Omit<Parameters<typeof createCheckoutData>[0], "paymentGateway">;

/**
 * The signed-in buyer's own sessions over what this page sells. Empty while it
 * loads, when it fails and when nobody is signed in: the sale is never held up
 * by it, and the server checks again when it commits.
 */
export function useBuyerClashes(item: Item | null): {
  clashes: ShownClash[];
  readAgain: () => void;
} {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const query = useQuery({
    queryKey: ["buyer-clashes", userId, item],
    enabled: !!userId && item !== null,
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      if (!item) return [];
      const response = await fetchWithIdentity("/api/checkout/buyer-clashes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          createCheckoutData({ ...item, paymentGateway: "RAZORPAY" }),
        ),
      });
      if (!response.ok) throw new Error("Couldn't read the buyer's calendar.");
      return AnswerSchema.parse(await response.json()).clashes;
    },
  });
  const { refetch } = query;
  const readAgain = useCallback(() => {
    if (userId) void refetch();
  }, [userId, refetch]);
  return { clashes: query.data ?? NONE, readAgain };
}
