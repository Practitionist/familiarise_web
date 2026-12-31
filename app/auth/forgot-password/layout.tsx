import type { Metadata } from "next";

// The page is a client component, which cannot name itself.
export const metadata: Metadata = { title: "Reset your password" };

export default function ForgotPasswordLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
