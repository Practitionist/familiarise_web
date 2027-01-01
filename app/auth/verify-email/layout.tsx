import type { Metadata } from "next";

// The page is a client component, which cannot name itself.
export const metadata: Metadata = { title: "Verify your email" };

export default function VerifyEmailLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
