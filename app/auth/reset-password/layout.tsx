import type { Metadata } from "next";

// The page is a client component, which cannot name itself.
export const metadata: Metadata = { title: "Choose a new password" };

export default function ResetPasswordLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
