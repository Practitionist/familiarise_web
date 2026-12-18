"use client";

import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { useCallback, useEffect, useState } from "react";

import { useToast } from "@/hooks/use-toast";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";
import { useMaintenanceState } from "@/providers/MaintenanceProvider";

import {
  maintenanceChangeSchema,
  maintenanceStatusSchema,
  preflightSchema,
  type MaintenanceChange,
  type MaintenanceState,
  type MaintenanceWindow,
  type Preflight,
} from "./maintenance-schemas";

const MAINTENANCE_API = "/api/admin/maintenance";

type ActivePhase = "DEGRADED" | "OFFLINE";

/** One change sent to the maintenance route, and how its outcomes are worded. */
interface ChangeRequest {
  method: "POST" | "PATCH" | "DELETE";
  body: Record<string, string | undefined>;
  /** The toast's title when the route refuses. */
  refused: string;
  /** The toast's title when the change went through with setup errors. */
  warned?: string;
}

/** Going offline carries the word the dialog asked for; the route requires it from another phase. */
const offlineConfirm = (phase: ActivePhase) =>
  phase === "OFFLINE" ? { confirm: TYPED_CONFIRM_WORDS.offline } : {};

/**
 * The maintenance page's state and its three changes (start, update, end).
 * Every change re-reads the status and the site banner afterwards, whether it
 * went through or not.
 */
export function useMaintenance() {
  const { refresh: refreshBanner } = useMaintenanceState();
  const { toast } = useToast();

  const [state, setState] = useState<MaintenanceState | null>(null);
  const [history, setHistory] = useState<MaintenanceWindow[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [bypassSecret, setBypassSecret] = useState<string | null>(null);
  const [bypassCookieToken, setBypassCookieToken] = useState<string | null>(
    null,
  );
  const [reason, setReason] = useState("");
  // An India wall time, as every operator time is typed.
  const [estimatedEnd, setEstimatedEnd] = useState("");
  // Whether the fields of a running window were edited since it was read.
  const [hasEdits, setHasEdits] = useState(false);
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch(MAINTENANCE_API);
      if (!res.ok) throw new Error("Maintenance state is unavailable");
      const raw: unknown = await res.json();
      const data = maintenanceStatusSchema.parse(raw);
      setState(data.state);
      setHistory(data.history);

      // A running window fills the form with what it holds.
      if (data.state.phase !== "OFF") {
        setReason(data.state.reason || "");
        setEstimatedEnd(toOperatorWallTime(data.state.estimatedEnd));
        if (data.state.bypassSecret) setBypassSecret(data.state.bypassSecret);
        const cookieToken =
          data.state.bypassCookieToken ?? data.bypassCookieToken ?? null;
        if (cookieToken) setBypassCookieToken(cookieToken);
      }
    } catch (error) {
      setState(null);
      setHistory([]);
      console.error("Failed to fetch maintenance state:", error);
      toast({
        title: "Something went wrong",
        description:
          "Unable to load the current status. Please refresh the page or try again later.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  /** Sends one change; null when it was refused or failed, which is already toasted. */
  const change = async (
    request: ChangeRequest,
  ): Promise<MaintenanceChange | null> => {
    setActionLoading(true);
    try {
      const res = await fetch(MAINTENANCE_API, {
        method: request.method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request.body),
      });
      const parsed = maintenanceChangeSchema.safeParse(
        await res.json().catch(() => null),
      );
      const data = parsed.success ? parsed.data : {};
      if (!res.ok) {
        toast({
          title: request.refused,
          description: data.error || "Request failed. Please try again.",
          variant: "destructive",
        });
        return null;
      }
      const firstSetupError = data.setupErrors?.[0];
      if (request.warned && firstSetupError) {
        toast({
          title: request.warned,
          description: firstSetupError,
          variant: "destructive",
        });
      }
      return data;
    } catch {
      toast({
        title: "Maintenance request failed",
        description: "Refresh the current status, then retry the action.",
        variant: "destructive",
      });
      return null;
    } finally {
      await Promise.allSettled([fetchState(), refreshBanner()]);
      setActionLoading(false);
    }
  };

  /** The estimated end as the route takes it; false when one is typed but is not a time. */
  const readEstimatedEnd = (): string | undefined | false => {
    const iso = fromOperatorWallTime(estimatedEnd)?.toISOString();
    if (estimatedEnd && !iso) {
      toast({
        title: "Invalid estimated end",
        description: "Please provide a valid date and time.",
        variant: "destructive",
      });
      return false;
    }
    return iso;
  };

  const start = async (phase: ActivePhase) => {
    const estimatedEndIso = readEstimatedEnd();
    if (estimatedEndIso === false) return;
    const data = await change({
      method: "POST",
      body: {
        phase,
        reason,
        estimatedEnd: estimatedEndIso,
        ...offlineConfirm(phase),
      },
      refused: "Failed to start maintenance",
      warned: "Maintenance started with warnings",
    });
    if (!data) return;
    setBypassSecret(data.bypassSecret ?? null);
    setBypassCookieToken(data.bypassCookieToken ?? null);
    setHasEdits(false);
  };

  const update = async (phase?: ActivePhase) => {
    const estimatedEndIso = readEstimatedEnd();
    if (estimatedEndIso === false) return;
    const data = await change({
      method: "PATCH",
      body: {
        reason,
        estimatedEnd: estimatedEndIso,
        ...(phase ? { phase, ...offlineConfirm(phase) } : {}),
      },
      refused: "Failed to update maintenance",
      warned: "Maintenance updated with warnings",
    });
    if (data) setHasEdits(false);
  };

  const end = async () => {
    const data = await change({
      method: "DELETE",
      body: { reason },
      refused: "Failed to end maintenance",
    });
    if (!data) return;
    setBypassSecret(null);
    setBypassCookieToken(null);
    setReason("");
    setEstimatedEnd("");
    setHasEdits(false);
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
          title: "Pre-flight check failed",
          description:
            (refusal.success && refusal.data.error) ||
            "Unable to run pre-flight checks.",
          variant: "destructive",
        });
        return;
      }
      setPreflight(parsed.data);
    } catch {
      toast({ title: "Pre-flight check failed", variant: "destructive" });
    } finally {
      setPreflightLoading(false);
    }
  };

  const active = state !== null && state.phase !== "OFF";
  return {
    state,
    history,
    loading,
    actionLoading,
    bypassSecret,
    bypassCookieToken,
    reason,
    estimatedEnd,
    hasEdits,
    preflight,
    preflightLoading,
    /** Typing in a running window's fields marks them edited. */
    setReason: (value: string) => {
      setReason(value);
      if (active) setHasEdits(true);
    },
    setEstimatedEnd: (value: string) => {
      setEstimatedEnd(value);
      if (active) setHasEdits(true);
    },
    fetchState,
    start,
    update,
    end,
    runPreflight,
  };
}
