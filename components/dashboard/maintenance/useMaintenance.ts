"use client";

import { useCallback, useEffect, useState } from "react";

import { useToast } from "@/hooks/use-toast";
import { fromOperatorWallTime } from "@/lib/time/operator-zone";
import { useMaintenanceState } from "@/providers/MaintenanceProvider";

import {
  maintenanceChangeSchema,
  maintenanceStatusSchema,
  preflightSchema,
  type MaintenanceChange,
  type MaintenancePhase,
  type MaintenanceState,
  type MaintenanceWindow,
  type Preflight,
} from "./maintenance-schemas";

const MAINTENANCE_API = "/api/admin/maintenance";

export type ActivePhase = "DEGRADED" | "OFFLINE";

/** What an operator typed for a change: the text people read, and when they expect it over. */
export interface MaintenanceInput {
  reason: string;
  /** An India wall time, as every operator time is typed; "" for none. */
  estimatedEnd: string;
}

/** The window (null for none) and phase a change was decided on; the server refuses it for any other. */
export interface SiteSeen {
  windowId: string | null;
  phase: MaintenancePhase;
}

/** The word the operator typed in a dialog, forwarded as given; the hook never adds one. */
const typedConfirm = (confirm: string | undefined) =>
  confirm ? { confirm } : {};

/** The end time as the route takes it; throws when one is typed but is not a time. */
function endIso(estimatedEnd: string): string | undefined {
  const iso = fromOperatorWallTime(estimatedEnd)?.toISOString();
  if (estimatedEnd && !iso) throw new Error("Enter the end time in full.");
  return iso;
}

/**
 * The maintenance state and its three changes (start, update, end). A refused
 * change throws, so its dialog stays open and shows it; the status and the
 * site banner are read again after every change, whether it went through or not.
 */
export function useMaintenance() {
  const { refresh: refreshBanner } = useMaintenanceState();
  const { toast } = useToast();

  const [state, setState] = useState<MaintenanceState | null>(null);
  const [history, setHistory] = useState<MaintenanceWindow[]>([]);
  const [loading, setLoading] = useState(true);
  const [bypassSecret, setBypassSecret] = useState<string | null>(null);
  const [bypassCookieToken, setBypassCookieToken] = useState<string | null>(
    null,
  );
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  /** Why the last change was refused, for when the state can't be read afterwards and the dialog goes with it. */
  const [refusal, setRefusal] = useState<string | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch(MAINTENANCE_API);
      if (!res.ok) throw new Error("Maintenance state is unavailable");
      const raw: unknown = await res.json();
      const data = maintenanceStatusSchema.parse(raw);
      setState(data.state);
      setHistory(data.history);

      if (data.state.phase !== "OFF") {
        if (data.state.bypassSecret) setBypassSecret(data.state.bypassSecret);
        const cookieToken =
          data.state.bypassCookieToken ?? data.bypassCookieToken ?? null;
        if (cookieToken) setBypassCookieToken(cookieToken);
      }
    } catch (error) {
      setState(null);
      setHistory([]);
      console.error("Failed to fetch maintenance state:", error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  /** Sends one change. Setup that only partly worked is said in a toast: the change itself stands. */
  const change = async (
    method: "POST" | "PATCH" | "DELETE",
    body: Record<string, unknown> & { expected: SiteSeen },
    done: string,
  ): Promise<MaintenanceChange> => {
    setRefusal(null);
    try {
      const res = await fetch(MAINTENANCE_API, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const parsed = maintenanceChangeSchema.safeParse(
        await res.json().catch(() => null),
      );
      const data = parsed.success ? parsed.data : {};
      if (!res.ok) {
        throw new Error(data.error || "That didn’t go through. Try again.");
      }
      const firstSetupError = data.setupErrors?.[0];
      toast(
        firstSetupError
          ? {
              title: `${done}, but one part didn’t work`,
              description: firstSetupError,
              variant: "destructive",
            }
          : { title: done },
      );
      return data;
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : null);
      throw error;
    } finally {
      await Promise.allSettled([fetchState(), refreshBanner()]);
    }
  };

  const start = async (
    expected: SiteSeen,
    phase: ActivePhase,
    { reason, estimatedEnd }: MaintenanceInput,
    confirm?: string,
  ) => {
    const data = await change(
      "POST",
      {
        expected,
        phase,
        reason,
        estimatedEnd: endIso(estimatedEnd),
        ...typedConfirm(confirm),
      },
      phase === "OFFLINE" ? "The site is offline" : "The notice is up",
    );
    setBypassSecret(data.bypassSecret ?? null);
    setBypassCookieToken(data.bypassCookieToken ?? null);
  };

  /** Changes the words or the end of a running window, or moves it to `phase`. */
  const update = async (
    expected: SiteSeen,
    phase: ActivePhase | undefined,
    { reason, estimatedEnd }: MaintenanceInput,
    confirm?: string,
  ) => {
    await change(
      "PATCH",
      {
        expected,
        reason,
        estimatedEnd: endIso(estimatedEnd),
        ...(phase ? { phase } : {}),
        ...typedConfirm(confirm),
      },
      phase === "OFFLINE" ? "The site is offline" : "Saved",
    );
  };

  const end = async (expected: SiteSeen, reason: string) => {
    await change("DELETE", { expected, reason }, "The site is open");
    setBypassSecret(null);
    setBypassCookieToken(null);
  };

  const runPreflight = async () => {
    setPreflightLoading(true);
    try {
      const res = await fetch(`${MAINTENANCE_API}/preflight`);
      const body: unknown = await res.json().catch(() => null);
      const parsed = preflightSchema.safeParse(body);
      if (!res.ok || !parsed.success) {
        const refusal = maintenanceChangeSchema.safeParse(body);
        toast({
          title: "The check didn’t work",
          description:
            (refusal.success && refusal.data.error) || "Try again in a moment.",
          variant: "destructive",
        });
        return;
      }
      setPreflight(parsed.data);
    } catch {
      toast({ title: "The check didn’t work", variant: "destructive" });
    } finally {
      setPreflightLoading(false);
    }
  };

  return {
    state,
    history,
    loading,
    bypassSecret,
    bypassCookieToken,
    preflight,
    preflightLoading,
    refusal,
    fetchState,
    start,
    update,
    end,
    runPreflight,
  };
}
