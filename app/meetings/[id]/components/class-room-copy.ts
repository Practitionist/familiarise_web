import { SPEAK_REFUSALS } from "@/lib/meetings/stage-qa";

/** The device a class learner pressed to be heard or seen. */
export type VoiceDevice = "mic" | "camera";

export const DEVICE_WORD: Record<VoiceDevice, string> = {
  mic: "microphone",
  camera: "camera",
};

interface Notice {
  title: string;
  description: string;
}

export type SpeakRefusal =
  | (typeof SPEAK_REFUSALS)[keyof typeof SPEAK_REFUSALS]
  /** Too many presses in a minute. */
  | "busy"
  /** No answer, or one that says nothing about this person. */
  | "failed";

/** Why a learner is not heard yet, and what to do next. A missing yes to the recording is asked for instead. */
export const REFUSAL_COPY: Record<
  Exclude<SpeakRefusal, typeof SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED>,
  Notice
> = {
  [SPEAK_REFUSALS.NOT_LIVE]: {
    title: "The class isn’t running right now",
    description: "You can speak as soon as your expert starts it.",
  },
  [SPEAK_REFUSALS.ACCESS_ENDED]: {
    title: "Your place in this class has ended",
    description:
      "So you can’t speak here any more. If that looks wrong, open More and choose Report a problem.",
  },
  [SPEAK_REFUSALS.HEARD_BY_ROLE]: {
    title: "You can already speak in this class",
    description: "Leave and join again, and your microphone will work.",
  },
  [SPEAK_REFUSALS.NOT_A_CLASS]: {
    title: "You can’t turn that on yourself here",
    description: "Write to the host in the chat, and they can help you.",
  },
  busy: {
    title: "One moment, please",
    description: "That was a lot of tries. Wait a minute, then press again.",
  },
  failed: {
    title: "That didn’t work",
    description: "Check your internet connection, then press again.",
  },
};

export const deviceTrouble = (device: VoiceDevice): Notice => ({
  title: `Your ${DEVICE_WORD[device]} didn’t start`,
  description:
    "Check that your browser allows it and no other app is using it, then press again.",
});

/** Why someone who could be heard no longer is, when no lock explains it. */
export function voiceLostCopy(
  why: "consent" | "open" | "locked" | "unknown",
): Notice {
  if (why === "consent") {
    return {
      title: "Your microphone and camera are off",
      description:
        "This class may be recorded, and you chose not to be. You can still watch and write in the chat.",
    };
  }
  return {
    title: "Your microphone and camera were turned off",
    description: {
      open: "You can turn them on again when you’d like to speak.",
      locked: "You can still watch. Raise your hand to ask to speak again.",
      unknown: "You can still watch, and ask to speak again.",
    }[why],
  };
}

/** Who reads the news of a lock: someone who runs the room, someone heard by their role, or a learner. */
export type LockReader = "host" | "speaker" | "learner";

export function lockNewsText(
  locked: boolean,
  reader: LockReader,
  mutedByIt: boolean,
): string {
  if (reader === "host") {
    return locked
      ? "The room is locked. Learners raise a hand to speak."
      : "The room is open. Learners can turn on their own microphone and camera.";
  }
  if (reader === "speaker") {
    return locked
      ? "The room is locked for learners. You can still speak."
      : "The room is open. Learners can speak too.";
  }
  if (!locked) {
    return "The room is open. Turn on your microphone when you’d like to speak.";
  }
  return mutedByIt
    ? "The host locked the room, so your microphone and camera are off. Raise your hand to speak."
    : "The room is locked. Raise your hand to speak.";
}

/** After a second try of a lock: it tells only what that try could check. */
export const LOCK_CONFIRMED: Notice = {
  title: "The lock is confirmed",
  description: "Anyone a host let speak since then can still be heard.",
};

export const LOCK_UNCONFIRMED =
  "The room is locked, but we couldn’t confirm that everyone is muted.";

/** Why a press of the lock did not work out. */
export function lockTroubleTitle(locking: boolean, isRetry: boolean): string {
  if (!locking) return "We couldn’t unlock the room";
  return isRetry
    ? "We still couldn’t confirm the lock"
    : "We couldn’t finish locking the room";
}

const LIST = new Intl.ListFormat("en-GB", {
  style: "long",
  type: "conjunction",
});
const MAX_NAMES = 3;

/** "Asha, Dev and 4 others", so a long list still fits on a phone. */
export function listNames(names: readonly string[]): string {
  if (names.length <= MAX_NAMES) return LIST.format(names);
  const shown = names.slice(0, MAX_NAMES - 1);
  return LIST.format([...shown, `${names.length - shown.length} others`]);
}
