import type { Metadata } from "next";

import { blogRobots } from "@/lib/blog/seo";

export function generateMetadata(): Metadata {
  const robots = blogRobots();
  return robots ? { robots } : {};
}

export default function BlogLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <>{children}</>;
}
