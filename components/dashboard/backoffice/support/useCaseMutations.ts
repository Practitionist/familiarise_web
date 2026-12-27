"use client";

import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { freshCaseUpdatedAt } from "@/components/support/resolution/resolution-data";
import { useToast } from "@/hooks/use-toast";
import { isStaleCaseError, throwSupportError } from "@/lib/support/error-copy";
import { resolveCaseBody } from "@/lib/support/resolve-body";
import { invalidateSupportCase } from "@/lib/support/support-keys";

import { forgetTurn, keepTurn, unheardTurnId } from "./replyDraftStore";
import type { CaseWorkspace } from "@/types/support-case";

async function send(url: string, method: "POST" | "PATCH", body: object) {
  if (!url) {
    throw new Error("Missing case endpoint URL");
  }
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) await throwSupportError(res, `${method} ${url}`);
}

export function useCaseMutations(c: CaseWorkspace | undefined) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { viewerId } = useBackofficeCapability();
  const pendingTurns = useRef(new Map<string, string>());
  const caseId = c?.caseId;
  const caseUrl = caseId ? `/api/support/cases/${caseId}` : "";

  const refresh = () => {
    if (caseId) void invalidateSupportCase(qc, caseId);
    void qc.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
  };

  const settle = (
    title: string,
    conflictMessage?: { title: string; description: string },
  ) => ({
    onSuccess: () => {
      toast({ title });
      refresh();
    },
    onError: (e: unknown) => {
      if (isStaleCaseError(e)) {
        refresh();
        toast({
          title:
            conflictMessage?.title ?? "The case changed — review and retry",
          description:
            conflictMessage?.description ??
            "We loaded the latest version of this case.",
        });
        return;
      }
      toast({
        title: "That didn't go through",
        description: e instanceof Error ? e.message : undefined,
        variant: "destructive",
      });
    },
  });

  const expectedUpdatedAt = async () =>
    (caseId ? await freshCaseUpdatedAt(qc, caseId) : undefined) ?? c?.updatedAt;

  const reply = useMutation({
    mutationFn: async ({
      message,
      note,
    }: {
      message: string;
      note: boolean;
    }) => {
      const turnKey = `${caseId}:${note}:${message}`;
      // Random v4, not newId(): an idempotency key.
      const clientTurnId =
        pendingTurns.current.get(turnKey) ??
        (note ? undefined : unheardTurnId(viewerId, caseId ?? "", message)) ??
        crypto.randomUUID();
      pendingTurns.current.set(turnKey, clientTurnId);
      // Kept until the server answers, so a reload resends the same turn.
      if (!note) keepTurn(viewerId, caseId ?? "", message, clientTurnId);
      await send(`${caseUrl}/messages`, "POST", {
        body: message,
        isInternal: note,
        clientTurnId,
        ...(note || !c?.lastMessageAt
          ? {}
          : { expectedLastMessageAt: c.lastMessageAt }),
      });
      pendingTurns.current.delete(turnKey);
      if (!note) forgetTurn(viewerId, caseId ?? "", clientTurnId);
    },
    ...settle("Sent", {
      title: "New message arrived before your send",
      description:
        "A new message or update landed on this case while you were typing. Read it before sending.",
    }),
  });

  // Resolving goes through `resolve`, which carries the customer's note.
  const setStatus = useMutation({
    mutationFn: async (status: "OPEN" | "IN_PROGRESS" | "CLOSED") =>
      send(caseUrl, "PATCH", {
        status,
        expectedUpdatedAt: await expectedUpdatedAt(),
      }),
    ...settle("Status updated"),
  });

  const resolve = useMutation({
    mutationFn: async (note: string) =>
      send(caseUrl, "PATCH", resolveCaseBody(note, await expectedUpdatedAt())),
    ...settle("Resolved"),
  });

  const update = useMutation({
    mutationFn: async (patch: {
      assignedToId?: string | null;
      priority?: string;
      note?: string;
    }) =>
      send(caseUrl, "PATCH", {
        ...patch,
        expectedUpdatedAt: await expectedUpdatedAt(),
      }),
    ...settle("Case updated"),
  });

  return { reply, setStatus, resolve, update };
}
