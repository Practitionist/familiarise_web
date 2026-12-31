"use client";

import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ErasureStatus } from "@prisma/client";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { useZoneClock } from "@/lib/time/use-zone-clock";

const ERASURE_REQUESTS = "/api/users/me/erasure-requests";
const QUERY_KEY = ["account-erasure-requests"];

const requestsSchema = z.object({
  data: z.array(
    z.object({
      status: z.nativeEnum(ErasureStatus),
      requestedAt: z.string(),
      /** Set when support opened the request for them. */
      processAfter: z.string().nullish(),
    }),
  ),
});

type ErasureRequest = z.infer<typeof requestsSchema>["data"][number];
type OpenErasureRequest = ErasureRequest & {
  status: "PENDING" | "IN_PROGRESS";
};

const isOpen = (request: ErasureRequest): request is OpenErasureRequest =>
  request.status === "PENDING" || request.status === "IN_PROGRESS";

/** The signed-in person's deletion request that nobody has settled yet; `retry` only when it could not be read. */
export function useOpenErasureRequest(): {
  request?: OpenErasureRequest;
  retry?: () => void;
} {
  const { data, isError, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => {
      const res = await fetch(ERASURE_REQUESTS);
      if (!res.ok) throw new Error("Couldn't load your deletion request");
      return requestsSchema.parse(await res.json()).data;
    },
  });
  return {
    request: data?.find(isOpen),
    retry: isError && !data ? () => void refetch() : undefined,
  };
}

/** The request could not be read, which is not the same as having none. */
export function ErasureRequestUnread({
  retry,
}: Readonly<{ retry: () => void }>) {
  return (
    <div role="alert" className="space-y-3 text-sm">
      <p>
        We couldn&apos;t check whether you already asked us to delete this
        account.
      </p>
      <Button variant="outline" className="h-10" onClick={retry}>
        Try again
      </Button>
    </div>
  );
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
        {request.processAfter
          ? `Our support team was asked to delete this account on ${asked}.`
          : `You asked us to delete this account on ${asked}.`}{" "}
        We have not started yet, so you can still keep it. While the request is
        open you can&apos;t make new bookings.
      </p>
      <ConfirmDialog
        trigger={<Button className="h-10">Keep my account</Button>}
        title="Keep your account?"
        description="This takes back your deletion request. Nothing has been deleted, and you can book again straight away."
        confirmLabel="Keep my account"
        cancelLabel="Not now"
        onConfirm={async () => {
          const res = await fetchWithIdentity(`${ERASURE_REQUESTS}/withdraw`, {
            method: "POST",
          });
          if (!res.ok) {
            const message = errorMessageFromBody(
              await res.json().catch(() => null),
              "We couldn't take back your request. Please try again.",
            );
            if (res.status !== 409) throw new Error(message);
            // Someone moved the request first: say so, and show where it stands now.
            toast({
              title: "Your request has changed",
              description: message,
              variant: "destructive",
            });
            void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
            return;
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
