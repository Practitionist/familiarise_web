import { auth } from "@/lib/auth";
import { VERIFICATION_CODE_TTL_SECONDS } from "@/lib/auth/account-lifecycle";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import prisma from "@/lib/prisma";

/**
 * The app's reset by code. A code is stored for every address, so trying one
 * takes the same steps and gives the same answers whether or not an account has
 * the address; it is mailed only to a customer account. Run it after the response.
 */
export async function sendPasswordResetCode(email: string): Promise<void> {
  const otp = await auth.api.createVerificationOTP({
    body: { email, type: "forget-password" },
  });
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, role: true },
  });
  if (!user || isBackofficeRole(user.role)) return;
  // Loaded on send so the email stack stays out of the route's auth graph.
  const { sendPasswordResetCodeEmail } = await import("@/lib/email");
  await sendPasswordResetCodeEmail({
    email,
    otp,
    expiresInMinutes: VERIFICATION_CODE_TTL_SECONDS / 60,
    userId: user.id,
  });
}
