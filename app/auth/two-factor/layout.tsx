import type { Metadata } from "next";

// The code page is a client component, which cannot name itself. A layout that
// sets a title stops the parent's template, so the pages below need it again.
export const metadata: Metadata = {
  title: { template: "%s | Familiarise", default: "Two-factor sign-in" },
};

export default function TwoFactorLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
