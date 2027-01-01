"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useChromePathname } from "@/lib/navigation/use-chrome-pathname";
import { MessageSquare } from "lucide-react";

import { BrandWordmark } from "@/components/brand/BrandWordmark";
import { BRAND_NAME } from "@/lib/brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  COMPANY_INFO,
  DARK_PATTERN_AUDIT,
  isDarkPatternAuditSigned,
} from "@/lib/company";
import { NEWSLETTER_NOTICE } from "@/lib/newsletter/notice";
import { isFooterHidden } from "@/lib/navigation/public-chrome";

interface FooterLink {
  label: string;
  href: string;
}

// Grouped by who the visitor is. Covers every Navbar destination, plus the company pages the bar leaves out.
const FOOTER_COLUMNS: { heading: string; links: FooterLink[] }[] = [
  {
    heading: "Explore",
    links: [
      { label: "Find experts", href: "/explore/experts" },
      { label: "Classes", href: "/explore/programs?tab=class" },
      { label: "Webinars", href: "/explore/programs?tab=webinar" },
      { label: "Digital products", href: "/explore/products" },
      {
        label: "Colleges and academies",
        href: "/explore/enterprise/organisations",
      },
    ],
  },
  {
    heading: "For learners",
    links: [
      { label: "College students", href: "/use-cases/college-students" },
      { label: "Early career professionals", href: "/use-cases/early-career" },
      { label: "Career switchers", href: "/use-cases/career-switchers" },
    ],
  },
  {
    heading: "How it works",
    links: [
      { label: "Overview", href: "/how-it-works" },
      { label: "One-to-one calls", href: "/one-to-one" },
      { label: "Mentorship", href: "/mentorship" },
      { label: "How classes work", href: "/classes" },
      { label: "How webinars work", href: "/webinars" },
      { label: "How digital products work", href: "/digital-products" },
    ],
  },
  {
    heading: "For experts",
    links: [
      { label: "Become an expert", href: "/become-an-expert" },
      { label: "Pricing & fees", href: "/pricing" },
      { label: "How we rank", href: "/how-we-rank" },
    ],
  },
  {
    heading: "For business",
    links: [
      { label: "Overview", href: "/enterprise" },
      { label: "Team training", href: "/enterprise/team-training" },
      {
        label: "Corporate mentorship",
        href: "/enterprise/corporate-mentorship",
      },
      { label: "For institutions", href: "/enterprise/institutions" },
      { label: "How funding works", href: "/enterprise/funding" },
      { label: "Security", href: "/enterprise/security" },
      { label: "Book a demo", href: "/enterprise/demo" },
    ],
  },
  {
    heading: "Company",
    links: [
      { label: "About", href: "/about" },
      { label: "Blog", href: "/blog" },
      { label: "Help Center", href: "/support" },
      { label: "Contact", href: "/contactus" },
    ],
  },
];

const LEGAL_LINKS: FooterLink[] = [
  { label: "Terms & Conditions", href: "/terms" },
  { label: "Privacy Policy", href: "/privacy" },
  { label: "Cancellation & Refund Policy", href: "/refund" },
  { label: "Reviews Policy", href: "/reviews-policy" },
  { label: "Grievance Redressal", href: "/grievance" },
];

/** The e-commerce rules ask for the certificate to be displayed prominently, so it joins every footer once signed. */
const legalLinks = (): FooterLink[] =>
  isDarkPatternAuditSigned(DARK_PATTERN_AUDIT)
    ? [
        ...LEGAL_LINKS,
        {
          label: "Dark-Pattern Compliance Certificate",
          href: "/compliance-certificate",
        },
      ]
    : LEGAL_LINKS;

const Footer: React.FC = () => {
  const pathname = useChromePathname();
  const [email, setEmail] = useState("");
  const [newsletterStatus, setNewsletterStatus] = useState<
    "idle" | "loading" | "success" | "error"
  >("idle");

  // Check if we're on the home page
  const isHomePage = pathname === "/";

  // Route list lives in lib/navigation/public-chrome.ts — it was duplicated
  // across Navbar/Footer/HeaderSpacer and had already drifted.
  if (isFooterHidden(pathname)) return null;

  const subscribeButtonLabel = {
    idle: "Subscribe",
    loading: "Subscribing...",
    success: "Check your email",
    error: "Subscribe",
  }[newsletterStatus];

  const handleNewsletterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || newsletterStatus === "loading") return;

    setNewsletterStatus("loading");
    try {
      const res = await fetch("/api/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Tagged by surface so the admin list can tell where signups come from.
        body: JSON.stringify({ email, source: "FOOTER" }),
      });
      if (!res.ok) throw new Error("Failed");
      setEmail("");
      setNewsletterStatus("success");
    } catch {
      setNewsletterStatus("error");
    }
  };

  return (
    <footer className="bg-black text-white mt-auto relative overflow-hidden">
      {/* Animated background - only on home page for continuous effect */}
      {isHomePage && (
        <>
          <div className="absolute inset-0">
            <div className="absolute top-1/4 left-1/4 w-[500px] h-[500px] bg-zinc-800/30 rounded-full blur-[120px] animate-blob" />
            <div className="absolute bottom-1/4 right-1/4 w-[400px] h-[400px] bg-zinc-700/20 rounded-full blur-[100px] animate-blob animation-delay-2000" />
            <div className="absolute top-1/2 right-1/3 w-[300px] h-[300px] bg-zinc-600/15 rounded-full blur-[80px] animate-blob animation-delay-4000" />
          </div>
          <div className="absolute inset-0 grid-pattern opacity-20" />
        </>
      )}

      {/* Newsletter signup — every marketing page, merged with the footer */}
      <div className="relative z-10 border-b border-zinc-800">
        <div className="container mx-auto px-4 md:px-6 py-20 md:py-28">
          <div className="max-w-2xl mx-auto text-center">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-zinc-700 to-zinc-900 flex items-center justify-center mx-auto mb-6 shadow-lg">
              <MessageSquare className="w-8 h-8 text-white" />
            </div>
            <h2 className="text-fluid-5xl font-bold tracking-tight text-white mb-4">
              Stay in the <span className="silver-text">loop</span>
            </h2>
            <p className="text-lg text-zinc-400 mb-8">
              Product news and launch updates from Familiarise, straight to your
              inbox.
            </p>

            <form
              className="flex flex-col sm:flex-row gap-3 max-w-md mx-auto"
              onSubmit={handleNewsletterSubmit}
            >
              <Input
                type="email"
                placeholder="Enter your email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-14 bg-zinc-900 border-zinc-800 text-white placeholder:text-zinc-400 rounded-xl focus:border-zinc-600 focus:ring-zinc-600"
              />
              <Button
                type="submit"
                size="lg"
                disabled={
                  newsletterStatus === "loading" ||
                  newsletterStatus === "success"
                }
                className="h-14 bg-white text-zinc-900 hover:bg-zinc-200 px-8 rounded-xl font-medium shrink-0"
              >
                {subscribeButtonLabel}
              </Button>
            </form>

            {newsletterStatus === "error" && (
              <p className="text-sm text-red-400 mt-2">
                Something went wrong. Please try again.
              </p>
            )}

            <p className="text-sm text-zinc-400 mt-4">
              {NEWSLETTER_NOTICE}{" "}
              <Link
                href="/privacy"
                className="underline hover:text-zinc-200 transition-colors"
              >
                Privacy Policy
              </Link>
            </p>
          </div>
        </div>
      </div>

      {/* Main Footer Content */}
      <div className="w-full px-4 md:px-8 xl:px-12 py-16 md:py-20 relative z-10">
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-8">
          {/* Brand Column */}
          <div className="col-span-2 md:col-span-3 lg:col-span-2">
            <Link href="/" className="inline-block mb-6">
              <div className="flex h-10 w-36 items-center">
                <BrandWordmark size="md" tone="inverse" />
              </div>
            </Link>
            <p className="text-zinc-400 text-sm leading-relaxed max-w-xs">
              Live classes, webinars, tutoring and private sessions with vetted
              experts who do the work every day.
            </p>
          </div>

          {FOOTER_COLUMNS.map((column) => (
            <div key={column.heading}>
              <h3 className="font-semibold text-white mb-4">
                {column.heading}
              </h3>
              <ul className="space-y-3">
                {column.links.map((link) => (
                  <li key={link.label}>
                    <Link
                      href={link.href}
                      className="text-sm text-zinc-400 hover:text-white transition-colors inline-flex items-center gap-1"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>

      {/* Decorative full-width wordmark; sized from Sora's ~5.23em width at this tracking so it spans the viewport. */}
      <div
        aria-hidden="true"
        className="relative z-10 select-none overflow-hidden px-4 pb-6 md:px-8 xl:px-12"
      >
        <p
          translate="no"
          className="whitespace-nowrap bg-gradient-to-b from-zinc-100 via-zinc-500 to-zinc-950 bg-clip-text text-center font-display text-[calc((100vw-2rem)/5.4)] md:text-[calc((100vw-4rem)/5.4)] xl:text-[calc((100vw-6rem)/5.4)] font-semibold leading-[0.85] tracking-[-0.03em] text-transparent"
        >
          {BRAND_NAME}
        </p>
      </div>

      {/* Bottom bar. The CIN, registered office and contact email are on the grievance page and the policy pages' company details. */}
      <div className="border-t border-zinc-800 relative z-10">
        <div className="w-full px-4 md:px-8 xl:px-12 py-6 flex flex-col items-center gap-4 text-center">
          <nav aria-label="Legal">
            <ul className="flex flex-wrap justify-center gap-x-6 gap-y-2">
              {legalLinks().map((link) => (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    className="text-sm text-zinc-400 hover:text-white transition-colors"
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <p className="text-sm text-zinc-400">
            © {new Date().getFullYear()} Familiarise, operated by{" "}
            {COMPANY_INFO.name}. All rights reserved.
          </p>
        </div>
      </div>
    </footer>
  );
};

export default Footer;
