"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CallingState,
  SfuModels,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { ListChecks, Users } from "lucide-react";
import { useRouter } from "next/navigation";

import { StreamVideoErrorBoundary } from "@/components/stream/StreamErrorBoundary";
import { useSession } from "@/lib/auth-client";
import {
  isAwaitingHostGoLive,
  isInCallChatAllowed,
  isOneToManyAppointmentType,
} from "@/lib/meetings/room-ready";
import {
  DISCONNECTION_TIMEOUT_SECONDS,
  describeCallingState,
} from "@/lib/stream/connection-state";
import {
  applyIncomingVideoSetting,
  type IncomingVideoSetting,
} from "@/lib/stream/incoming-video";
import { leaveCallAndReleaseMedia } from "@/lib/stream/media-teardown";
import { cn } from "@/utils/tailwind";

import { afterCallHref } from "../after-call-href";
import { useMeetingRecording } from "../hooks/useMeetingRecording";
import { useRecordingNotice } from "../hooks/useRecordingNotice";
import { useSessionInfo } from "../session-info";
import { AttendeeModeration } from "./AttendeeModeration";
import { CallLayout, type CallLayoutType } from "./CallLayout";
import CallEnded, { type CallOutcome } from "./CallEnded";
import { ConnectionStateScreen } from "./ConnectionStateScreen";
import {
  ControlBar,
  HandButton,
  type RoomPanel,
  useRoomRights,
} from "./ControlBar";
import CallExitButton from "./EndCallButton";
import { LockButton, LockRoomDialog } from "./LockRoom";
import { MorePanel } from "./MorePanel";
import { MuteAllButton } from "./MuteAllButton";
import { ReactionsControl } from "./ReactionsControl";
import RecordingControls from "./RecordingControls";
import { RoomHeader } from "./RoomHeader";
import { RoomLine } from "./RoomLine";
import { ScreenShareControl } from "./ScreenShareControl";
import { SidePanel } from "./SidePanel";
import { StageChatDrawer } from "./StageChatDrawer";
import { AskToSpeakDialog, StageRequestList } from "./StageControls";
import { StagePinnedBannerOverlay } from "./StagePinnedBannerOverlay";
import { StageQaDrawer } from "./StageQaDrawer";
import { BarButton, HEADLINE } from "./ui";
import { useRoomQaAndChat } from "./useRoomQaAndChat";
import { useStageControls, type StageState } from "./useStageControls";

export { isInCallChatAllowed };

const useDefaultTrue = () => true;
const useDefaultUndefined = () => undefined;

const PANEL_TITLES: Record<Exclude<RoomPanel, null>, string> = {
  chat: "Chat",
  qa: "Questions",
  participants: "People",
  more: "More",
};

/** What a webinar or class attendee sees before the host starts. */
function WaitingToStart({ hostName }: Readonly<{ hostName: string | null }>) {
  const firstName = hostName?.split(" ")[0];
  return (
    <div
      data-testid="backstage-waiting-room"
      role="status"
      className="grid h-full place-items-center p-6"
    >
      <div className="max-w-[34rem]">
        <h2
          className={cn(HEADLINE, "text-[clamp(2rem,4vw,3.5rem)] leading-none")}
        >
          We start when {firstName ?? "your host"} is ready.
        </h2>
        <p className="mt-4 text-lg text-zinc-300">
          You’re in the right place. The picture appears here by itself, so
          there is nothing to press.
        </p>
      </div>
    </div>
  );
}

interface MeetingRoomProps {
  onRejoin: () => void;
  role?: "host" | "participant" | null;
  /** When a co-presenter may start the broadcast, as the join answered it; Stream's copy of the start can be old. */
  startsLiveFrom?: string | null;
}

const lockSlot = (stage: StageState) =>
  function lock(className: string) {
    return <LockButton stage={stage} className={className} />;
  };

const MeetingRoom = ({
  onRejoin,
  role,
  startsLiveFrom = null,
}: MeetingRoomProps) => {
  const router = useRouter();
  const { data: session } = useSession();
  const call = useCall();
  const callStateHooks = useCallStateHooks();
  const { useCallCallingState, useCallEndedAt, useParticipantCount } =
    callStateHooks;
  const useIsCallLive = callStateHooks.useIsCallLive ?? useDefaultTrue;
  const useCallSettings = callStateHooks.useCallSettings ?? useDefaultUndefined;
  const useCallCustomData =
    callStateHooks.useCallCustomData ?? useDefaultUndefined;

  const [panel, setPanel] = useState<RoomPanel>(null);
  const [chosenLayout, setChosenLayout] = useState<CallLayoutType | null>(null);
  // Both are tied to the call they happened to, so a rejoin's new call starts clean.
  const [exit, setExit] = useState<{
    call: typeof call;
    kind: "leaving" | "ending";
  } | null>(null);
  const [after, setAfter] = useState<{
    call: typeof call;
    outcome: CallOutcome;
  } | null>(null);
  const exiting = exit && exit.call === call ? exit.kind : null;

  const { meetingId, recordingEnabled } = useMeetingRecording(call?.id);
  const recordingChoice = useRecordingNotice(
    recordingEnabled ? call?.id : undefined,
  );
  const mayRecord =
    role === "host" && recordingChoice.notice?.required === true;
  const reloadRecordingChoice = recordingChoice.reload;
  // Pressing Record saves that host's yes on the server, so a host who is asked reads it back.
  useEffect(() => {
    if (!call || !mayRecord) return;
    return call.on("call.recording_started", reloadRecordingChoice);
  }, [call, mayRecord, reloadRecordingChoice]);

  const callingState = useCallCallingState();
  const callEndedAt = useCallEndedAt();
  const participantCount = useParticipantCount();
  const isCallLive = useIsCallLive();
  const callSettings = useCallSettings();
  const callCustomData = useCallCustomData();
  const rights = useRoomRights();

  useEffect(() => {
    call?.setDisconnectionTimeout(DISCONNECTION_TIMEOUT_SECONDS);
  }, [call]);

  // The media server closes a removed participant's connection with the
  // reason "kicked"; a call that ended for everyone carries another reason.
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    if (!call) return;
    return call.on("callEnded", (event) => {
      if (event.reason === SfuModels.CallEndedReason.KICKED) setRemoved(true);
    });
  }, [call]);

  const info = useSessionInfo(role);
  const isHost = info.isHost;
  const chatAllowed = isInCallChatAllowed(info.appointmentType);
  const isGroup = isOneToManyAppointmentType(info.appointmentType);
  const awaitingGoLive = isAwaitingHostGoLive({
    appointmentType: info.appointmentType,
    isCallLive,
    isBackstageEnabled: Boolean(callSettings?.backstage?.enabled),
  });
  const stage = useStageControls({
    appointmentType: info.appointmentType,
    isHost,
    startsLiveFrom: startsLiveFrom ? new Date(startsLiveFrom) : null,
    zone: session?.user?.timezone ?? null,
    recordingChoice: recordingEnabled ? recordingChoice : undefined,
  });
  const defaultIncomingVideoCap: IncomingVideoSetting = isGroup
    ? "720p"
    : "480p";
  const layout =
    chosenLayout ?? (info.appointmentType === "CLASS" ? "grid" : "speaker");

  const {
    questions,
    chatMessages,
    unreadChatCount,
    activeBanner,
    qaError,
    isQaSubmitting,
    isChatSubmitting,
    handleSendChatMessage,
    handleToggleChatReaction,
    handleAskQuestion,
    handleToggleUpvote,
    handleAnswerQuestion,
    handleReopenQuestion,
    handlePinQuestion,
    handleUnpinQuestion,
  } = useRoomQaAndChat({
    call,
    callCustomData,
    inCallChatAllowed: chatAllowed,
    isHost,
    activeSideTab: panel === "more" ? null : panel,
  });

  useEffect(() => {
    if (
      call &&
      typeof call.setIncomingVideoEnabled === "function" &&
      typeof call.setPreferredIncomingVideoResolution === "function"
    ) {
      applyIncomingVideoSetting(call, defaultIncomingVideoCap);
    }
  }, [call, defaultIncomingVideoCap]);

  const handleEnding = useCallback(
    () => setExit({ call, kind: "ending" }),
    [call],
  );
  const handleEnded = useCallback(
    (closed: boolean) => {
      setExit(null);
      setAfter({ call, outcome: closed ? "ended-by-me" : "left" });
    },
    [call],
  );

  const releaseMedia = async () => {
    try {
      await leaveCallAndReleaseMedia(call);
    } catch (error) {
      console.error("Error releasing media while leaving call:", error);
    }
  };

  const handleLeaveForSelf = async () => {
    setExit({ call, kind: "leaving" });
    await releaseMedia();
    setExit(null);
    setAfter({ call, outcome: "left" });
  };

  const handleReturnHome = async () => {
    await releaseMedia();
    router.push(
      afterCallHref(session?.user, {
        isHost,
        organizationId: info.organizationId,
      }),
    );
  };

  const outcome = ((): CallOutcome | null => {
    if (after && after.call === call) return after.outcome;
    if (exiting) return null;
    if (removed) return "removed";
    return callEndedAt ? "ended" : null;
  })();
  if (outcome) {
    return (
      <CallEnded
        outcome={outcome}
        isHost={isHost}
        meetingId={call?.id ?? ""}
        appointmentId={info.appointmentId}
        expertName={info.hostName}
        onRejoin={onRejoin}
        onReturnHome={() => void handleReturnHome()}
      />
    );
  }

  // Not connected: the header stays and the picture makes way for what is happening.
  const advice = exiting
    ? {
        tone: "loading" as const,
        title: exiting === "ending" ? "Ending the call…" : "Leaving…",
        description:
          exiting === "ending"
            ? "Closing the room for everyone and releasing your camera and microphone."
            : "Releasing your camera and microphone.",
        canRejoin: false,
      }
    : describeCallingState(callingState);
  const openPanel = advice ? null : panel;
  const toggle = (next: Exclude<RoomPanel, null>) =>
    setPanel((current) => (current === next ? null : next));
  const openQuestions = questions.filter((q) => q.status !== "answered").length;

  const record = (className?: string) =>
    isHost && recordingEnabled && meetingId ? (
      <RecordingControls
        meetingId={meetingId}
        recordingEnabled={recordingEnabled}
        showOnlyButton
        isHost={isHost}
        className={className}
      />
    ) : null;
  const hand = stage.needsStageRequest
    ? {
        raised: stage.hasRaisedHand,
        onToggle: () => void stage.toggleHand(),
      }
    : undefined;

  const { ownDevices } = stage;
  const speaks = rights.speak || ownDevices !== undefined;

  /** The bar's controls a phone has no room for, listed in More. */
  const moreControls = (
    <>
      {rights.speak && <ScreenShareControl />}
      {record()}
      <LockButton stage={stage} />
      {speaks && hand && <HandButton hand={hand} />}
      {rights.react && (speaks || hand) && <ReactionsControl />}
      {chatAllowed && isGroup && speaks && (
        <BarButton
          label="Questions"
          badge={openQuestions}
          badgeLabel="open"
          icon={<ListChecks className="h-6 w-6" />}
          onClick={() => setPanel("qa")}
        />
      )}
      <BarButton
        data-testid="more-people"
        label="People"
        badge={stage.requests.length}
        badgeLabel="would like to speak"
        icon={<Users className="h-6 w-6" />}
        onClick={() => setPanel("participants")}
      />
    </>
  );

  const panelBody = (name: Exclude<RoomPanel, null>) => {
    if (name === "chat") {
      return (
        <StageChatDrawer
          messages={chatMessages}
          currentUserId={session?.user?.id}
          onSendMessage={handleSendChatMessage}
          onToggleReaction={handleToggleChatReaction}
          isSubmitting={isChatSubmitting}
          error={qaError}
        />
      );
    }
    if (name === "qa") {
      return (
        <StageQaDrawer
          questions={questions}
          activeBanner={activeBanner}
          isHost={isHost}
          currentUserId={session?.user?.id}
          onAskQuestion={handleAskQuestion}
          onToggleUpvote={handleToggleUpvote}
          onAnswerQuestion={handleAnswerQuestion}
          onReopenQuestion={handleReopenQuestion}
          onPinQuestion={handlePinQuestion}
          onUnpinQuestion={handleUnpinQuestion}
          isSubmitting={isQaSubmitting}
          error={qaError}
        />
      );
    }
    if (name === "more") {
      return (
        <MorePanel
          extraControls={moreControls}
          layout={layout}
          onLayoutChange={setChosenLayout}
          listenOnly={!speaks}
          onWriteQuestion={
            chatAllowed && !isGroup ? () => setPanel("qa") : undefined
          }
          callId={call?.id ?? null}
        />
      );
    }
    return (
      <section
        className="min-h-0 flex-1 overflow-y-auto p-4"
        // Scrolls, so the keyboard must be able to reach it.
        tabIndex={0}
        aria-label="Everyone here"
      >
        <StageRequestList stage={stage} />
        <AttendeeModeration
          eventTitle={info.offeringTitle ?? info.fallbackTitle}
          canRemove={!info.isExtraSession}
          canModerate={isHost && isGroup}
          lockAnswers={stage.lockControl?.answers}
        />
        {isHost && (
          <div className="mt-4 empty:hidden">
            <MuteAllButton />
          </div>
        )}
      </section>
    );
  };

  return (
    <StreamVideoErrorBoundary>
      <section
        data-in-call-chat-blocked={chatAllowed ? "false" : "true"}
        className="rm-page relative flex h-dvh w-full flex-col overflow-hidden text-white"
      >
        <RoomHeader
          info={info}
          locked={stage.roomLocked}
          readsLock={stage.awaitingGoLive || stage.isOnStage}
          recording={
            meetingId && recordingEnabled ? (
              <RecordingControls
                meetingId={meetingId}
                recordingEnabled={recordingEnabled}
                showOnlyIndicator
                isHost={isHost}
                choice={recordingChoice}
                className="order-last w-full md:order-none md:w-auto"
              />
            ) : null
          }
        />
        {!advice && (
          <RoomLine
            info={info}
            isHost={isHost}
            stage={stage}
            waitingCount={Math.max(0, participantCount - 1)}
          />
        )}

        <div
          className={cn(
            "grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-3 px-3 md:px-6",
            openPanel &&
              "lg:grid-cols-[minmax(0,1fr)_23rem] landscape-compact:grid-cols-[minmax(0,1fr)_20rem]",
          )}
        >
          <div
            data-testid="stage-area"
            className={cn(
              "rm-stage relative min-h-0 min-w-0",
              openPanel && "hidden landscape-compact:block lg:block",
            )}
          >
            {advice ? (
              <ConnectionStateScreen
                advice={advice}
                isOffline={callingState === CallingState.OFFLINE}
                onRejoin={onRejoin}
                onLeave={() => void handleLeaveForSelf()}
              />
            ) : (
              <>
                {awaitingGoLive && !isHost ? (
                  <WaitingToStart hostName={info.hostName} />
                ) : (
                  <CallLayout layout={layout} isGroup={isGroup} />
                )}
                {chatAllowed && (
                  <StagePinnedBannerOverlay
                    banner={activeBanner}
                    isHost={isHost}
                    onUnpin={handleUnpinQuestion}
                    isUpdating={isQaSubmitting}
                    error={qaError}
                  />
                )}
              </>
            )}
          </div>
          {openPanel && (
            <SidePanel
              key={openPanel}
              title={PANEL_TITLES[openPanel]}
              onClose={() => setPanel(null)}
            >
              {panelBody(openPanel)}
            </SidePanel>
          )}
        </div>

        {!advice && (
          <ControlBar
            panel={panel}
            onToggle={toggle}
            chatAllowed={chatAllowed}
            isGroup={isGroup}
            unreadChat={unreadChatCount}
            openQuestions={openQuestions}
            handsWaiting={stage.requests.length}
            hand={hand}
            ownDevices={ownDevices}
            lock={stage.lockControl ? lockSlot(stage) : undefined}
            record={record}
            leave={
              <CallExitButton
                isHost={isHost}
                onLeaveForSelf={handleLeaveForSelf}
                onEnding={handleEnding}
                onEnded={handleEnded}
              />
            }
          />
        )}
        <AskToSpeakDialog stage={stage} />
        <LockRoomDialog stage={stage} />
      </section>
    </StreamVideoErrorBoundary>
  );
};

export default MeetingRoom;
