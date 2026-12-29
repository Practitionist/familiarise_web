"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useToast } from "@/hooks/use-toast";
import { fetchWithReauth } from "@/lib/auth/reauth-client";

/** A door's typed refusal, with the code and status the route answered. */
export class OpsDoorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

type DoorMethod = "POST" | "PATCH" | "DELETE";

/** Sends one console door (a POST unless `method` says otherwise); a refusal throws with the route's own copy. */
export async function callOpsDoor(
  url: string,
  body: Record<string, unknown>,
  method: DoorMethod = "POST",
): Promise<Record<string, unknown>> {
  const res = await fetchWithReauth(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new OpsDoorError(
      typeof json.error === "string" ? json.error : "The action failed.",
      typeof json.code === "string" ? json.code : "FAILED",
      res.status,
    );
  }
  return json;
}

/** A door as a mutation: toasts the outcome and refreshes the given reads. */
export function useOpsDoor(opts: {
  /** The success toast, or how to word it from the route's answer. */
  success: string | ((data: Record<string, unknown>) => string);
  invalidate: readonly (readonly unknown[])[];
  onDone?: (data: Record<string, unknown>) => void;
  onFailed?: () => void;
  /** A door's own copy for a refusal code, in place of the route's message. */
  refusalCopy?: Readonly<Record<string, string>>;
  /** The refusal toast's title; names the action that did not go through. */
  failure?: string;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      url,
      body,
      method,
    }: {
      url: string;
      body: Record<string, unknown>;
      method?: DoorMethod;
    }) => callOpsDoor(url, body, method),
    onSuccess: (data) => {
      const done =
        typeof opts.success === "string" ? opts.success : opts.success(data);
      toast({ title: done });
      opts.onDone?.(data);
    },
    onError: (err: Error) => {
      toast({
        title: opts.failure ?? "That action didn't go through",
        description:
          (err instanceof OpsDoorError && opts.refusalCopy?.[err.code]) ||
          err.message,
        variant: "destructive",
      });
      opts.onFailed?.();
    },
    // A refused gateway door can still have moved state before it failed.
    onSettled: () => {
      for (const key of opts.invalidate)
        void queryClient.invalidateQueries({ queryKey: [...key] });
    },
  });
}

/**
 * One door behind a confirm dialog. A refusal throws, so the dialog stays open
 * and shows it; the given reads refresh either way, because a refusal can mean
 * the record moved on.
 */
export function useDoor(invalidate: readonly (readonly unknown[])[]) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  return async (
    url: string,
    body: Record<string, unknown>,
    done: string | ((data: Record<string, unknown>) => string),
    method: DoorMethod = "POST",
  ): Promise<Record<string, unknown>> => {
    try {
      const data = await callOpsDoor(url, body, method);
      toast({ title: typeof done === "string" ? done : done(data) });
      return data;
    } finally {
      for (const key of [...invalidate, ["backoffice-nav-counts"]])
        void queryClient.invalidateQueries({ queryKey: [...key] });
    }
  };
}
