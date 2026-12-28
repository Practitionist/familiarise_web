"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Call, useStreamVideoClient } from "@stream-io/video-react-sdk";

import { provisionAppointmentMeeting } from "@/actions/stream/meetings/meeting.action";
import { streamLogger } from "@/lib/stream-logger";
import { leaveCallAndReleaseMedia } from "@/lib/stream/media-teardown";
import {
  JoinHttpError,
  MAX_PROVIDER_AUTO_RETRIES,
  VideoClientTimeoutError,
  providerRetryDelayMs,
  toJoinFailure,
  type JoinFailure,
} from "../join-failure";

export interface MeetingAccessResult {
  hasAccess: boolean;
  role: "host" | "participant" | null;
  /** A host-side presenter who is not the plan's host. */
  coPresenter?: boolean;
  /** Set when they may start the broadcast only from this time on: the session's booked start now. */
  startsLiveFrom?: string | null;
  message: string;
  code?: "CONSENT_REQUIRED" | "TOO_EARLY" | "SESSION_ENDED";
  startsAt?: string | null;
  endsAt?: string | null;
  canReopen?: boolean;
}

/** What the participant had on when the connection died, so a rejoin restores it. */
interface DeviceSnapshot {
  microphone: boolean;
  camera: boolean;
}

/**
 * Resolve the Stream call for a meeting id, gated by the server.
 *
 * #1134 P0-2 — this used to `client.queryCalls()` and, on a miss,
 * `client.call("default", callId).getOrCreate()`. That ran in PARALLEL with the
 * access check on the page, so any signed-in user who opened
 * `/meetings/<anything>` minted a billable Stream call and became its
 * `created_by` before being shown "Access Denied". Two such ghosts —
 * `default:smoke-test-nonexistent` and `default:test-meeting` — were still
 * sitting in the production app months later.
 *
 * The client no longer creates anything. It asks `/api/meetings/[id]/join`,
 * which grants call membership only after confirming the caller is on this
 * appointment. A non-participant gets a 403 with no Stream object created, and —
 * with `join-call` moved to `call_member` — could not join even holding a call
 * handle. `client.call()` below constructs a local object and writes nothing.
 *
 * `rejoin()` is the manual recovery from `RECONNECTING_FAILED` and `LEFT`, both
 * of which are terminal for a Call instance: the SDK requires a NEW one. It
 * bumps a nonce in the effect deps, so recovery goes back through the join route
 * rather than around it — that route is what grants Stream membership, and
 * `call.join()` on a fresh handle without it would be refused by Stream itself.
 */
/**
 * How long to wait for the video client before calling it a failure.
 *
 * Sized against the provider, not picked round: `StreamProviderImpl` retries up
 * to five times with `min(1000 * 2^n, 30_000)` backoff, so its ladder is
 * 2 + 4 + 8 + 16 = 30 seconds of waiting plus the connect attempts themselves.
 * A shorter bound would fire while the provider was still legitimately retrying
 * and would have succeeded. This only elapses once it has genuinely given up,
 * or never started.
 */
const CLIENT_WAIT_TIMEOUT_MS = 45_000;

const OCCURRENCE_PREFIX = "occurrence-";
const UUID_LENGTH = 36;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extracts the occurrence slot ID from a join error payload or an
 * `occurrence-<uuid>` call identifier.
 */
function resolveUnprovisionedSlotId(
  callId: string,
  occurrenceId: unknown,
): string | null {
  if (typeof occurrenceId === "string" && occurrenceId.length > 0) {
    return occurrenceId;
  }
  if (!callId.startsWith(OCCURRENCE_PREFIX)) {
    return null;
  }
  const rest = callId.slice(OCCURRENCE_PREFIX.length);
  const candidateUuid = rest.slice(0, UUID_LENGTH);
  if (UUID_PATTERN.test(candidateUuid)) {
    return candidateUuid;
  }
  return rest.length > 0 ? rest : null;
}

/**
 * Resolves and joins the Stream Video call for a meeting identifier, self-healing
 * unprovisioned rooms and managing device state across reconnects.
 */
export const useGetCallById = (callId: string) => {
  const [call, setCall] = useState<Call | null>(null);
  const [isCallLoading, setIsCallLoading] = useState(true);
  const [failure, setFailure] = useState<JoinFailure | null>(null);
  const [autoRetryCount, setAutoRetryCount] = useState(0);
  const [access, setAccess] = useState<MeetingAccessResult | null>(null);
  const [consentRequired, setConsentRequired] = useState(false);
  const [rejoinKey, setRejoinKey] = useState(0);
  const [retryKey, setRetryKey] = useState(0);
  const client = useStreamVideoClient();

  // The call being replaced, and the devices it was using. Refs rather than
  // deps: reading them must not re-run the resolution effect.
  const previousCall = useRef<Call | null>(null);
  const deviceSnapshot = useRef<DeviceSnapshot | null>(null);

  const rejoin = useCallback(() => {
    const current = previousCall.current;
    if (current) {
      // Rejoining must not silently switch the camera back on for someone who
      // had turned it off. The fresh instance starts from the call type's
      // defaults, so the previous choice is carried across by hand.
      deviceSnapshot.current = {
        microphone: current.microphone.state.status === "enabled",
        camera: current.camera.state.status === "enabled",
      };
    }
    setRejoinKey((key) => key + 1);
  }, []);

  const runAgain = useCallback(() => {
    setConsentRequired(false);
    setRetryKey((key) => key + 1);
  }, []);

  /** A person's retry restarts the automatic budget for the provider-unavailable state. */
  const retryJoin = useCallback(() => {
    setAutoRetryCount(0);
    runAgain();
  }, [runAgain]);

  // The failure card stays mounted while a retry runs, so this waits for the run to settle.
  useEffect(() => {
    if (
      failure?.kind !== "provider_unavailable" ||
      isCallLoading ||
      autoRetryCount >= MAX_PROVIDER_AUTO_RETRIES
    ) {
      return;
    }
    const timer = setTimeout(() => {
      setAutoRetryCount((count) => count + 1);
      runAgain();
    }, providerRetryDelayMs(autoRetryCount));
    return () => clearTimeout(timer);
  }, [failure, isCallLoading, autoRetryCount, runAgain]);

  /**
   * The client may never arrive — Stream unconfigured, a token fetch that keeps
   * failing, a provider that errored out. The resolution effect below returns
   * early in that case and re-runs only when `client` or `callId` changes, so
   * `isCallLoading` stayed true forever and `page.tsx` rendered
   * `MeetingRoomSkeleton` with no error, no message and no way out.
   *
   * Waiting is still the right default — see the comment on the early return —
   * so this bounds the wait rather than removing it.
   */
  useEffect(() => {
    if (client || !callId) return;

    // A retry with no client re-arms the wait instead of doing nothing.
    setIsCallLoading(true);
    const timer = setTimeout(() => {
      setFailure(toJoinFailure(new VideoClientTimeoutError()));
      setIsCallLoading(false);
    }, CLIENT_WAIT_TIMEOUT_MS);

    return () => clearTimeout(timer);
  }, [client, callId, retryKey]);

  useEffect(() => {
    if (!callId) {
      setFailure(toJoinFailure(new Error("Call ID is required")));
      setIsCallLoading(false);
      return;
    }
    // The provider mounts the video client lazily, so `undefined` here is the
    // normal cold-load state, not a failure. Stay in `loading` and let the
    // effect re-run once the client lands — surfacing an error at this point
    // produced a visible "Video client not available" flash on every cold open.
    if (!client) return;

    // Guards a slow response for a previous `callId` from overwriting a newer
    // one, and a `setState` after unmount.
    let cancelled = false;

    // #1270 — `callInstance.get()` below applies the call type's
    // camera_default_on/mic_default_on, so the devices are LIVE from that line
    // on. Every exit that does not hand the instance to state — a `cancelled`
    // bail, a throw, an unmount mid-flight — used to drop the only reference to
    // it and leave the camera light on for the life of the tab.
    //
    // Declared out here so the effect's cleanup can release an instance whose
    // `get()`/`join()` is still pending. The handle is deliberately NOT cleared
    // on release: `applyDeviceConfig` runs at the TAIL of `get()`, so a cleanup
    // that fires mid-flight can release devices that are then re-enabled a
    // moment later. Keeping the handle lets the `finally` — which runs after
    // `get()` settles — release them again. Teardown is idempotent, and being
    // called twice is much cheaper than the leak.
    let inFlight: Call | null = null;
    let adopted = false;
    const releaseIfUnadopted = async () => {
      if (!adopted && inFlight) await leaveCallAndReleaseMedia(inFlight);
    };

    const run = async () => {
      setIsCallLoading(true);
      setConsentRequired(false);

      const isRejoin = rejoinKey > 0;

      try {
        // Release the dead instance BEFORE acquiring a new one, so the camera
        // is not held twice on the same device across the swap.
        if (isRejoin && previousCall.current) {
          await leaveCallAndReleaseMedia(previousCall.current);
        }

        let response = await fetch(
          `/api/meetings/${encodeURIComponent(callId)}/join`,
          { method: "POST" },
        );

        if (cancelled) return;

        let healRefusalMessage: string | null = null;
        if (
          !response.ok &&
          (response.status === 409 || response.status === 404)
        ) {
          const initialBody = await response
            .clone()
            .json()
            .catch(() => ({}));
          const isUnprovisionedRoom =
            response.status === 409 &&
            initialBody?.code === "ROOM_NOT_PROVISIONED";
          const isDirectOccurrenceUrl =
            response.status === 404 &&
            initialBody?.reason === "not_found" &&
            /^occurrence-([0-9a-f-]{36})$/i.test(callId);

          if (isUnprovisionedRoom || isDirectOccurrenceUrl) {
            const slotId = resolveUnprovisionedSlotId(
              callId,
              initialBody?.occurrenceId,
            );

            if (slotId) {
              try {
                const provisioned = await provisionAppointmentMeeting({
                  id: slotId,
                });
                if (cancelled) return;
                if (provisioned.ok) {
                  response = await fetch(
                    `/api/meetings/${encodeURIComponent(provisioned.streamCallId || callId)}/join`,
                    { method: "POST" },
                  );
                  if (cancelled) return;
                } else if (isDirectOccurrenceUrl) {
                  healRefusalMessage = provisioned.refusal;
                }
              } catch (healErr) {
                streamLogger.warn(
                  "Self-heal provisioning failed during meeting join",
                  {
                    callId,
                    slotId,
                    reason:
                      healErr instanceof Error
                        ? healErr.message
                        : String(healErr),
                  },
                );
              }
            }
          }
        }

        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          const message =
            healRefusalMessage ??
            (typeof body?.error === "string"
              ? body.error
              : "Could not join this meeting.");

          // Only an authorization verdict is an access denial. Everything else
          // — Stream down (503), a server fault (500), a bad id (400) — used to
          // land here too and render as "You are not authorized to join this
          // meeting", telling a legitimate participant they had been refused
          // when the truth was an outage.
          const refused =
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404;

          if (refused) {
            const isConsentRefusal =
              response.status === 403 &&
              (body?.code === "CONSENT_REQUIRED" ||
                /consent for live video|consent.*required/i.test(message));
            setConsentRequired(isConsentRefusal);
            setAccess({
              hasAccess: false,
              role: null,
              message,
              code: body?.code,
              startsAt:
                typeof body?.startsAt === "string" ? body.startsAt : null,
              endsAt: typeof body?.endsAt === "string" ? body.endsAt : null,
              canReopen:
                typeof body?.canReopen === "boolean" ? body.canReopen : false,
            });
            setFailure(null);
            setCall(null);
            previousCall.current = null;
            return;
          }

          // A failure, not a verdict: it gets a retry face instead of a dead-end
          // "access denied". The catch below clears `previousCall`.
          throw new JoinHttpError(
            message,
            response.status,
            body?.phase === "DEGRADED",
          );
        }

        const data = (await response.json()) as {
          callType: string;
          callId: string;
          role: "host" | "participant";
          coPresenter?: boolean;
          startsLiveFrom?: string;
        };

        if (cancelled) return;

        // `client.call()` only constructs the local handle — it performs no
        // network write, so nothing is created for a caller who got this far.
        const callInstance = client.call(data.callType, data.callId);
        inFlight = callInstance;
        await callInstance.get();

        if (cancelled) return;

        // A rejoin lands the person back where they were. The first resolve
        // does NOT join: that is the lobby's decision, and it is where the
        // recording notice is consented to.
        if (isRejoin) {
          await callInstance.join();
          await restoreDevices(callInstance, deviceSnapshot.current);
        }

        if (cancelled) return;

        setFailure(null);
        setAutoRetryCount(0);
        setAccess({
          hasAccess: true,
          role: data.role,
          coPresenter: data.coPresenter === true,
          startsLiveFrom: data.startsLiveFrom ?? null,
          message: "Access granted",
        });
        previousCall.current = callInstance;
        setCall(callInstance);
        adopted = true;
      } catch (err) {
        if (cancelled) return;
        const joinFailure = toJoinFailure(err);
        // A provider outage retries itself; only unexpected failures reach Sentry.
        if (joinFailure.kind === "provider_unavailable") {
          streamLogger.warn("Meeting join hit a provider outage", {
            callId,
            reason: joinFailure.message,
          });
        } else {
          streamLogger.error("Failed to resolve meeting call", err, { callId });
        }
        setFailure(joinFailure);
        setCall(null);
        previousCall.current = null;
      } finally {
        // Anything still in flight here was never handed to state, so nothing
        // else can ever release it.
        await releaseIfUnadopted();
        if (!cancelled) setIsCallLoading(false);
      }
    };

    void run();

    return () => {
      cancelled = true;
      // Do not wait for the in-flight SDK call to settle before cutting
      // capture — the user has already navigated away.
      void releaseIfUnadopted();
    };
  }, [client, callId, rejoinKey, retryKey]);

  return {
    call,
    isCallLoading,
    failure,
    autoRetryCount,
    access,
    consentRequired,
    rejoin,
    retryJoin,
  };
};

/**
 * Puts the microphone and camera back the way the participant left them.
 *
 * Settled independently: a camera that refuses to come back must not be the
 * reason the microphone stays off, and neither may fail the rejoin — being
 * reconnected with the wrong device state still beats not being reconnected.
 */
async function restoreDevices(
  call: Call,
  snapshot: DeviceSnapshot | null,
): Promise<void> {
  if (!snapshot) return;

  const results = await Promise.allSettled([
    snapshot.microphone ? call.microphone.enable() : call.microphone.disable(),
    snapshot.camera ? call.camera.enable() : call.camera.disable(),
  ]);

  for (const result of results) {
    if (result.status === "rejected") {
      streamLogger.warn("Could not restore a device after rejoin", {
        reason: String(result.reason),
      });
    }
  }
}
