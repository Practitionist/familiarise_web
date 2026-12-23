import { z } from "zod";
import type { Tag } from "resend";

/** What `emails.send` receives for one message; the outbox row keeps it and the relay sends it back. */
export interface WireRequest {
  from: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  headers?: Record<string, string>;
  tags?: Tag[];
}

interface WireFields {
  from: string;
  to: string;
  subject: string;
  html: string;
  text?: string | null;
  replyTo?: string | null;
  headers?: Record<string, string> | null;
  tags?: readonly Tag[] | null;
}

/** A row whose stored request cannot be sent as stored: the relay invents no field of it. */
export const STORED_REQUEST_INVALID = "review:stored_request_invalid";

// Postgres returns a JSONB object's keys shortest first, then bytewise.
function jsonbKeyOrder([a]: [string, string], [b]: [string, string]): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : 1;
}

/**
 * The one shape of a send, with its fields in a fixed order and its headers
 * in the order the row returns them, so a resend of the row is byte-identical.
 */
export function wireRequestOf(fields: WireFields): WireRequest {
  const request: WireRequest = {
    from: fields.from,
    to: fields.to,
    subject: fields.subject,
    html: fields.html,
  };
  if (typeof fields.text === "string") request.text = fields.text;
  if (typeof fields.replyTo === "string") request.replyTo = fields.replyTo;
  if (fields.headers) {
    request.headers = Object.fromEntries(
      Object.entries(fields.headers).sort(jsonbKeyOrder),
    );
  }
  if (fields.tags) {
    request.tags = fields.tags.map(({ name, value }) => ({ name, value }));
  }
  return request;
}

// Resend's rule for a tag's name and value.
const tagPart = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

const storedRequestSchema = z.object({
  fromAddress: z.string().min(1),
  headers: z.record(z.string(), z.string()).nullable(),
  tags: z.array(z.object({ name: tagPart, value: tagPart })).nullable(),
});

/** The request a row stored, or null when it does not parse or names no sender. */
export function storedRequestOf(row: {
  fromAddress: string | null;
  recipient: string;
  subject: string;
  htmlBody: string;
  textBody: string | null;
  replyTo: string | null;
  headers: unknown;
  tags: unknown;
}): WireRequest | null {
  const parsed = storedRequestSchema.safeParse(row);
  if (!parsed.success) return null;
  return wireRequestOf({
    from: parsed.data.fromAddress,
    to: row.recipient,
    subject: row.subject,
    html: row.htmlBody,
    text: row.textBody,
    replyTo: row.replyTo,
    headers: parsed.data.headers,
    tags: parsed.data.tags,
  });
}
