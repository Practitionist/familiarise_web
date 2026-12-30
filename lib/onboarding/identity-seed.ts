import prisma from "@/lib/prisma";

/** What an account already says about a person; the date of birth is `YYYY-MM-DD`. */
export type IdentitySeed = {
  name: string;
  email: string;
  phone?: string;
  timezone?: string;
  dateOfBirth?: string;
  gender?: string | null;
  city?: string;
  country?: string;
  bio?: string;
  linkedinUrl?: string;
};

/** The answers onboarding starts from, or null for an account that is gone. */
export async function readIdentitySeed(
  userId: string,
): Promise<IdentitySeed | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      email: true,
      phone: true,
      timezone: true,
      dateOfBirth: true,
      gender: true,
      city: true,
      country: true,
      bio: true,
      linkedinUrl: true,
    },
  });
  if (!user) return null;
  return {
    name: user.name,
    email: user.email,
    phone: user.phone ?? undefined,
    timezone: user.timezone ?? undefined,
    dateOfBirth: user.dateOfBirth?.toISOString().slice(0, 10),
    gender: user.gender,
    city: user.city ?? undefined,
    country: user.country ?? undefined,
    bio: user.bio ?? undefined,
    linkedinUrl: user.linkedinUrl ?? undefined,
  };
}
