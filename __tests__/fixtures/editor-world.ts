/**
 * One host, one webinar or class plan and the bookings around it, behind a
 * client the plan editor's routes write to and every calendar reader queries by
 * its own `where` (`draft-hold-world`). A transaction that throws restores the
 * rows it changed.
 */
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
} from "./draft-hold-world";
import { applyData, matchesWhere, type Row, type Where } from "./mem-db";

type Kind = "class" | "webinar";
interface EventRow extends Row {
  id: string;
  status: "DRAFT" | "SCHEDULED";
}
interface Args {
  where?: Where;
  data?: Row | Row[];
}

const ALWAYS_OPEN = {
  startsAt: new Date("2030-01-01T00:00:00.000Z"),
  endsAt: new Date("2033-01-01T00:00:00.000Z"),
};

export const SECOND_COHOST = {
  profileId: "second-cohost-profile",
  userId: "second-cohost-user",
};
const COHOSTS = [
  { ...COHOST, name: "Meera" },
  { ...SECOND_COHOST, name: "Tomas" },
];

const state = {
  appointments: [] as Row[],
  kind: "class" as Kind,
  event: null as EventRow | null,
  events: 0,
  paid: 0,
  seats: 0,
  cohosts: [] as { hours: "always" | "never" }[],
  beforeWrite: null as null | (() => void),
};

const sessionsOf = (appointment: Row | undefined) =>
  (appointment?.occurrences ?? []) as Row[];
const booking = () =>
  state.appointments.find(
    (a) => state.event && a[`${state.kind}Id`] === state.event.id,
  );
const eventStatusRow = () => booking()?.[state.kind] as Row | undefined;

/** What the tests read and set. */
export const world = {
  get appointments() {
    return state.appointments;
  },
  get eventId() {
    return state.event?.id;
  },
  get periodStart() {
    const start = state.event?.schedulingPeriodStartsAt as Date | null;
    return start?.toISOString() ?? null;
  },
  /** Payments standing on the booking, whoever still holds a seat. */
  set paid(count: number) {
    state.paid = count;
  },
  /** Live learner seats on the booking. */
  set seats(count: number) {
    state.seats = count;
  },
  /** The event's live sessions, earliest first. */
  live: () =>
    sessionsOf(booking())
      .filter((s) => !s.deletedAt && s.completionStatus === "SCHEDULED")
      .sort((a, b) => Number(a.startsAt) - Number(b.startsAt)),
  appointmentId: () => booking()?.id as string | undefined,
  /** The next create is a second event of the same host. */
  nextEvent: () => {
    state.event = null;
  },
  /** The first is Meera (`COHOST`), the second Tomas (`SECOND_COHOST`). */
  addCohost: (cohost: { hours: "always" | "never" }) => {
    state.cohosts.push(cohost);
  },
  /** Another tab publishes the event after the next save has read it, before that save writes. */
  publishedMeanwhile: () => {
    state.beforeWrite = () => {
      const event = state.event as EventRow;
      event.status = "SCHEDULED";
      const nested = eventStatusRow();
      if (nested) nested.status = "SCHEDULED";
    };
  },
  get status() {
    return state.event?.status;
  },
};

export function resetEditorWorld(): void {
  Object.assign(state, {
    appointments: [],
    event: null,
    events: 0,
    paid: 0,
    seats: 0,
    cohosts: [],
    beforeWrite: null,
  });
}

const plan = () => ({
  id: "plan-1",
  title: "Spanish B1",
  expertProfileId: HOST.profileId,
  expertProfile: { id: HOST.profileId, userId: HOST.userId },
  organizationId: null,
  maxParticipants: 10,
  durationInHours: 1,
  sessionsPerWeek: 1,
  durationInMonths: 1,
  sessionDurationInHours: 1,
  pricePaise: 200_000,
  totalSessions: 4,
  screenShare: "P720",
  topics: [],
  classContents: [],
  classes: [],
  webinars: [],
});

function addBooking(sessions: Row[]): Row {
  const event = state.event as EventRow;
  const row = eventAppointment({
    id: `${event.id}-booking`,
    kind: state.kind,
    status: event.status,
    sessions: sessions.map((s) => ({
      meeting: null,
      incidentRemedies: [],
      ...s,
    })),
  });
  row[`${state.kind}Id`] = event.id;
  state.appointments.push(row);
  return row;
}

/** The event as a route answers it: its sessions without their back-reference. */
const eventRow = () => {
  const row = booking();
  return (
    state.event && {
      ...state.event,
      appointment: row
        ? {
            id: row.id,
            occurrences: sessionsOf(row).map(
              ({ appointment: _back, ...session }) => session,
            ),
          }
        : null,
      [`${state.kind}Plan`]: plan(),
    }
  );
};

const eventTable = (kind: Kind) => ({
  create: async ({ data }: { data: Row }) => {
    state.kind = kind;
    state.events += 1;
    const { appointment, [`${kind}Plan`]: _plan, ...fields } = data;
    state.event = {
      schedulingPeriodStartsAt: null,
      maxParticipants: null,
      ...fields,
      id: `${kind}-${state.events}`,
    } as unknown as EventRow;
    const nested = appointment as
      { create: { occurrences: { create: Row | Row[] } } } | undefined;
    if (nested) addBooking([nested.create.occurrences.create].flat());
    return eventRow();
  },
  findFirst: async () => eventRow(),
  findUnique: async () => eventRow(),
  findUniqueOrThrow: async () => eventRow(),
  update: async ({ data }: { data: Row }) => {
    applyData(state.event as Row, data);
    return eventRow();
  },
  ...Object.fromEntries(
    ["updateMany", "updateManyAndReturn"].map((op) => [
      op,
      async ({ where, data }: { where: Where; data: Row }) => {
        const event = state.event as EventRow;
        const hit = matchesWhere(event, where);
        if (hit) {
          applyData(event, data);
          const nested = eventStatusRow();
          if (nested) nested.status = event.status;
        }
        if (op === "updateMany") return { count: hit ? 1 : 0 };
        return hit ? [{ ...event }] : [];
      },
    ]),
  ),
});

const matching = (where?: Where) =>
  state.appointments
    .flatMap(sessionsOf)
    .filter((session) => matchesWhere(session, where));

function insertSession(data: Row): Row {
  const appointment = state.appointments.find(
    (a) => a.id === data.appointmentId,
  ) as Row;
  const row: Row = {
    id: `${String(appointment.id)}-added-${String(data.ordinal)}-${Number(data.startsAt)}`,
    appointment,
    deletedAt: null,
    hostCancelledAt: null,
    completionStatus: "SCHEDULED",
    meeting: null,
    incidentRemedies: [],
    ...data,
  };
  sessionsOf(appointment).push(row);
  return row;
}

const reads = () => occupancyDb(state.appointments);
const models: Record<string, Record<string, unknown>> = {
  class: eventTable("class"),
  webinar: eventTable("webinar"),
  classPlan: {},
  webinarPlan: {},
  expertProfile: {},
  availabilityWindowCustom: {
    findMany: async ({ where }: Args) =>
      COHOSTS.some(
        ({ profileId }, i) =>
          where?.expertProfileId === profileId &&
          state.cohosts[i]?.hours !== "always",
      )
        ? []
        : [ALWAYS_OPEN],
  },
  collaborator: {
    findMany: async () =>
      state.cohosts.map((_cohost, i) => ({
        status: "ACCEPTED",
        expertProfileId: COHOSTS[i].profileId,
        expertProfile: {
          user: { id: COHOSTS[i].userId, name: COHOSTS[i].name },
        },
      })),
  },
  payment: { count: async () => state.paid },
  appointmentParticipant: {
    count: async () => state.seats,
    findMany: async () => [],
    createMany: async () => ({ count: 1 }),
    updateMany: async () => ({ count: 1 }),
  },
  /** The host is an active expert of every organisation a test names. */
  orgMembership: {
    count: async () => 1,
    findFirst: async () => ({
      userId: HOST.userId,
      user: { name: "Asha Rao", timezone: "Asia/Kolkata" },
    }),
  },
  appointment: {
    findFirst: (a: never) => reads().appointment.findFirst(a),
    findMany: (a: never) => reads().appointment.findMany(a),
    findUnique: async ({ where }: Args) =>
      state.appointments.find((a) => matchesWhere(a, where)) ?? null,
    create: async ({ data }: { data: Row }) =>
      addBooking(
        [
          (data.occurrences as { create: Row | Row[] } | undefined)?.create ??
            [],
        ].flat(),
      ),
  },
  appointmentOccurrence: {
    findFirst: (a: never) => reads().appointmentOccurrence.findFirst(a),
    findMany: (a: never) => reads().appointmentOccurrence.findMany(a),
    count: async ({ where }: Args) => matching(where).length,
    aggregate: async () => ({ _max: { ordinal: 0 } }),
    create: async ({ data }: { data: Row }) => insertSession(data),
    createMany: async ({ data }: { data: Row[] }) => {
      data.forEach(insertSession);
      return { count: data.length };
    },
    deleteMany: async ({ where }: Args) => {
      const gone = new Set(matching(where));
      for (const appointment of state.appointments) {
        appointment.occurrences = sessionsOf(appointment).filter(
          (s) => !gone.has(s),
        );
      }
      return { count: gone.size };
    },
    update: async ({ where, data }: { where: Where; data: Row }) => {
      const [hit] = matching(where);
      applyData(hit, data);
      return hit;
    },
    updateMany: async ({ where, data }: { where: Where; data: Row }) => {
      const hits = matching(where);
      hits.forEach((hit) => applyData(hit, data));
      return { count: hits.length };
    },
  },
};
for (const table of ["classPlan", "webinarPlan"]) {
  models[table] = {
    create: async () => plan(),
    update: async () => plan(),
    findUnique: async () => plan(),
  };
}
const profile = async ({ where }: Args) => {
  const who = [HOST, ...COHOSTS].find(
    (e) => e.profileId === where?.id || e.userId === where?.userId,
  );
  return who
    ? {
        id: who.profileId,
        userId: who.userId,
        scheduleType: "CUSTOM",
        deletedAt: null,
        user: { timezone: "Asia/Kolkata" },
      }
    : null;
};
models.expertProfile = { findFirst: profile, findUnique: profile };

/** What a table no test sets answers: nothing found, everything written. */
const quiet = (op: string) => async () => {
  if (op === "findMany" || op.endsWith("AndReturn")) return [];
  if (op === "count") return 0;
  return op.endsWith("Many") ? { count: 1 } : null;
};

function snapshot(): () => void {
  const rows = state.appointments.map((row) => ({
    row,
    sessions: sessionsOf(row).map((session) => ({
      session,
      was: { ...session },
    })),
  }));
  const event = state.event && { ...state.event };
  return () => {
    state.event = event;
    state.appointments.splice(
      0,
      state.appointments.length,
      ...rows.map(({ row, sessions }) => {
        row.occurrences = sessions.map(({ session, was }) =>
          Object.assign(session, was),
        );
        return row;
      }),
    );
    const nested = eventStatusRow();
    if (nested && event) nested.status = event.status;
  };
}

/** The one client: the routes' global reads and their transaction. */
export const editorPrisma: object = new Proxy(
  {},
  {
    get: (_client, name: string) => {
      if (name === "$transaction") {
        return async (run: (tx: unknown) => Promise<unknown>) => {
          state.beforeWrite?.();
          state.beforeWrite = null;
          const restore = snapshot();
          try {
            return await run(editorPrisma);
          } catch (error) {
            restore();
            throw error;
          }
        };
      }
      if (name.startsWith("$")) return async () => [];
      if (name === "then") return undefined;
      return new Proxy(models[name] ?? {}, {
        get: (table: Record<string, unknown>, op: string) =>
          table[op] ?? quiet(op),
      });
    },
  },
);

const request = (body: Row) => ({ json: async () => body }) as never;
const COMMON = {
  expertProfileId: HOST.profileId,
  title: "Advanced Pottery",
  description: "A long enough description to satisfy the plan schema rules.",
  pricePaise: 200_000,
  maxParticipants: 10,
  language: "English",
  level: "BEGINNER",
  topics: ["pottery"],
  learningOutcomes: ["Throw a bowl"],
};

/** A class save as the editor sends it: four weekly one-hour sessions. */
export const classBody = (over: Row) =>
  request({
    ...COMMON,
    durationInMonths: 1,
    sessionsPerWeek: 1,
    sessionDurationInHours: 1,
    classContents: [
      { title: "Week one", description: "Wedging clay", hoursAllotted: 1 },
    ],
    ...over,
  });

/** A one-hour webinar save as the editor sends it. */
export const webinarBody = (over: Row) =>
  request({ ...COMMON, durationInHours: 1, ...over });
