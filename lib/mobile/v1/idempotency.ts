import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { withIdempotency } from "@/lib/api/idempotency";
import { MobileRefusal } from "@/lib/mobile/v1/refusal";

// What withIdempotency takes; a key outside it is refused here in the v1 shape.
const Key = z.string().trim().min(10).max(255);
const WebRefusal = z.object({ error: z.string(), code: z.string().optional() });

/**
 * Runs a write that must not happen twice. The key is required here, unlike on
 * the web. `run` returns what a repeat with the same key gets again, so keep
 * personal data out of it: it is stored for a day.
 */
export async function onceByKey<S extends z.ZodType>(
  req: NextRequest,
  options: { scope: string; userId: string; result: S },
  run: (body: unknown) => Promise<z.input<S>>,
): Promise<z.output<S>> {
  if (!Key.safeParse(req.headers.get("Idempotency-Key")).success) {
    throw new MobileRefusal({
      code: "IDEMPOTENCY_KEY_REQUIRED",
      httpStatus: 400,
      userMessage: "This request is missing its Idempotency-Key.",
    });
  }
  const answer = await withIdempotency(
    req,
    { scope: options.scope, userId: options.userId, rerunSafe: true },
    async (body) => NextResponse.json(await run(body)),
  );
  const body: unknown = await answer.json();
  if (answer.ok) return options.result.parse(body);
  // Only withIdempotency itself answers here: `run` refuses by throwing.
  const refused = WebRefusal.parse(body);
  throw new MobileRefusal({
    code: refused.code ?? "VALIDATION_FAILED",
    httpStatus: refused.code ? answer.status : 422,
    userMessage: refused.error,
  });
}
