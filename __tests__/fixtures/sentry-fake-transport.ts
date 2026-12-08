import * as Sentry from "@sentry/nextjs";

export const SYNTHETIC_DSN =
  "https://0123456789abcdef0123456789abcdef@o0123456789abcdef.ingest.us.sentry.io/0123456789abcdef";

type TransportOptions = Parameters<typeof Sentry.createTransport>[0];

/** A real SDK transport over a 30 ms fake HTTP layer that collects every delivered error event. */
export function slowCollectingTransport(delivered: Sentry.Event[]) {
  return (options: TransportOptions) =>
    Sentry.createTransport(options, async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const lines = String(request.body).split("\n").filter(Boolean);
      // Envelope: header line, then an (item header, payload) line pair per item.
      for (let i = 1; i + 1 < lines.length; i += 2) {
        if (JSON.parse(lines[i] ?? "{}").type === "event") {
          delivered.push(JSON.parse(lines[i + 1] ?? "{}") as Sentry.Event);
        }
      }
      return { statusCode: 200 };
    });
}

/** One event the scripted transport was handed, with the status it answered. */
export type ScriptedDelivery = { event: Sentry.Event; status: number };

/** The events in one envelope body. */
function eventsOf(body: unknown): Sentry.Event[] {
  const lines = String(body).split("\n").filter(Boolean);
  const events: Sentry.Event[] = [];
  // Envelope: header line, then an (item header, payload) line pair per item.
  for (let i = 1; i + 1 < lines.length; i += 2) {
    if (JSON.parse(lines[i] ?? "{}").type === "event") {
      events.push(JSON.parse(lines[i + 1] ?? "{}") as Sentry.Event);
    }
  }
  return events;
}

/**
 * A real SDK transport whose fake HTTP layer answers each request with the
 * next entry of `script` (a status, or a promise of one the test settles
 * later), then 200. `onRequest` sees each request's events as they are handed
 * over; `seen` records them with the status once answered.
 */
export function scriptedStatusTransport(
  script: Array<number | Promise<number>>,
  seen: ScriptedDelivery[],
  onRequest: (events: Sentry.Event[]) => void = () => {},
) {
  return (options: TransportOptions) =>
    Sentry.createTransport(options, async (request) => {
      const events = eventsOf(request.body);
      onRequest(events);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const status = await (script.shift() ?? 200);
      for (const event of events) seen.push({ event, status });
      return { statusCode: status };
    });
}
