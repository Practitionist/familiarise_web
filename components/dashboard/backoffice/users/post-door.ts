import { z } from "zod";

/** A door's answer as User 360 reads it: a refusal's copy, or the dashboard link. */
const doorAnswerSchema = z.object({
  error: z.string().optional(),
  href: z.string().optional(),
});

/** Posts one audited action; a refusal throws with the route's own copy. */
export async function postDoor(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed = doorAnswerSchema.safeParse(await res.json().catch(() => ({})));
  const json = parsed.success ? parsed.data : {};
  if (!res.ok) throw new Error(json.error ?? "That did not go through.");
  return json;
}
