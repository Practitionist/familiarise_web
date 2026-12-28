export interface TimedSession {
  startsAt: Date;
  endsAt: Date;
  /** The join window is open. */
  joinable: boolean;
}

export const byStart = (a: TimedSession, b: TimedSession) =>
  a.startsAt.getTime() - b.startsAt.getTime();

/** Under way or about to start, then ended but still open to rejoin, then later. */
export function nextFirst(now: Date) {
  const rank = (session: TimedSession) => {
    if (!session.joinable) return 2;
    return session.endsAt.getTime() > now.getTime() ? 0 : 1;
  };
  return (a: TimedSession, b: TimedSession) =>
    rank(a) - rank(b) || byStart(a, b);
}
