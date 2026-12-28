"use client";

import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ErasureStatus } from "@prisma/client";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { useZoneClock } from "@/lib/time/use-zone-clock";

const ERASURE_REQUESTS = "/api/users/me/erasure-requests";
const QUERY_KEY = ["account-erasure-requests"];

const requestsSchema = z.object({
  data: z.array(
    z.object({
      status: z.nativeEnum(ErasureStatus),
      requestedAt: z.string(),
    }),
  ),
});

type ErasureRequest = z.infer<typeof requestsSchema>["data"][number];
type OpenErasureRequest = ErasureRequest & {
  status: "PENDING" | "IN_PROGRESS";
};

const isOpen = (request: ErasureRequest): request is OpenErasureRequest =>
  request.status === "PENDING" || request.status === "IN_PROGRESS";

/** The signed-in person's deletion request that nobody has settled yet, or undefined. */
export function useOpenErasureRequest(): OpenErasureRequest | undefined {
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => {
      const res = await fetch(ERASURE_REQUESTS);
      if (!res.ok) throw new Error("Couldn't load your deletion request");
      return requestsSchema.parse(await res.json()).data;
    },
  });
  return data?.find(isOpen);
}

/** What stands on an open deletion request, and the way back while staff have not started. */
export function KeepAccount({
  request,
}: Readonly<{ request: OpenErasureRequest }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const clock = useZoneClock();
  const asked = clock.date(request.requestedAt);

  if (request.status === "IN_PROGRESS") {
    return (
      <p className="text-sm">
        You asked us to delete this account on {asked} and we have already
        started, so it can&apos;t be kept from here.{" "}
        <Link href="/support" className="underline">
          Contact support
        </Link>{" "}
        now if you still want it.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">
        You asked us to delete this account on {asked}. We have not started yet,
        so you can still keep it. While the request is open you can&apos;t make
        new bookings.
      </p>
      <ConfirmDialog
        trigger={<Button className="h-10">Keep my account</Button>}
        title="Keep your account?"
        description="This takes back your deletion request. Nothing has been deleted, and you can book again straight away."
        confirmLabel="Keep my account"
        cancelLabel="Not now"
        onConfirm={async () => {
          const res = await fetch(`${ERASURE_REQUESTS}/withdraw`, {
            method: "POST",
          });
          if (!res.ok) {
            throw new Error(
              errorMessageFromBody(
                await res.json().catch(() => null),
                "We couldn't take back your request. Please try again.",
              ),
            );
          }
          toast({
            title: "Your account stays open",
            description: "Your deletion request is taken back.",
          });
          void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
        }}
      />
    </div>
  );
}
