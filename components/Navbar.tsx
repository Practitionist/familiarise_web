"use client";

import { ChevronDown, Menu, X } from "lucide-react";
import { useSession } from "@/lib/auth-client";
import {
  accountBaseLinks,
  accountFacetLinks,
} from "@/lib/navigation/account-menu";
import { useDashboardFacets } from "@/hooks/useDashboardFacets";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import { Skeleton } from "@/components/ui/skeleton";
import Link from "next/link";
import { useChromePathname } from "@/lib/navigation/use-chrome-pathname";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { BrandWordmark } from "@/components/brand/BrandWordmark";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { resolveAuthView, useRememberedAuth } from "@/hooks/useRememberedAuth";
import { hasDarkHero, isChromeHidden } from "@/lib/navigation/public-chrome";
import {
  NAV_FLAT_LINKS,
  NAV_GROUPS,
  type NavDropdownGroup,
  type NavDropdownItem,
} from "@/lib/navigation/public-nav";
import { useAnnouncementBar } from "@/providers/AnnouncementBarProvider";

const defaultUserImage = "/avif/static/assets/default-profile.avif";

// ─── Dropdown Panel (Desktop) ────────────────────────────────────────────────

function DropdownLink({
  item,
  onClose,
}: {
  item: NavDropdownItem;
  onClose: () => void;
}) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      onClick={onClose}
      className="flex items-start gap-3 px-3 py-2.5 rounded-lg transition-colors hover:bg-muted"
    >
      <div className="mt-0.5 w-8 h-8 rounded-lg bg-muted flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-muted-foreground" />
      </div>
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{item.label}</div>
        <p className="text-xs text-muted-foreground mt-0.5">
          {item.description}
        </p>
      </div>
    </Link>
  );
}

function DesktopDropdownPanel({
  group,
  onClose,
  panelId,
}: {
  group: NavDropdownGroup;
  onClose: () => void;
  panelId: string;
}) {
  const isMega = group.variant === "mega";
  const panelWidth = isMega ? "w-[620px]" : "w-80";

  return (
    <div
      id={panelId}
      // Mega panels centre on the VIEWPORT (fixed), list panels on their
      // trigger (absolute) — a wide panel hung off a narrow left-side trigger
      // reads as badly misaligned.
      //
      // Centred with `inset-x-0 mx-auto`, never `left-1/2 -translate-x-1/2`:
      // a transform-based centre fights other transforms. Margin centring
      // can't be clobbered.
      className={`inset-x-0 mx-auto bg-popover rounded-xl shadow-xl border border-border overflow-hidden z-[1100] animate-in fade-in slide-in-from-top-1 duration-150 ${
        isMega
          ? `fixed max-w-[calc(100vw-2rem)] ${panelWidth}`
          : `absolute top-full mt-2 ${panelWidth}`
      }`}
      style={
        isMega
          ? {
              top: `calc(var(--maintenance-banner-height, 0px) + var(--announcement-bar-height, 0px) + var(--navbar-height) + 0.5rem)`,
            }
          : undefined
      }
    >
      <div className={isMega ? "p-4 grid grid-cols-2 gap-2" : "p-2"}>
        {group.columns.map((column) => (
          <div key={column.heading} className="min-w-0">
            {isMega && (
              <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground px-3 pb-1.5">
                {column.heading}
              </p>
            )}
            {column.items.map((item) => (
              <DropdownLink
                key={item.href + item.label}
                item={item}
                onClose={onClose}
              />
            ))}
          </div>
        ))}
      </div>

      {/* Category chips */}
      {group.categoryChips && group.categoryChips.length > 0 && (
        <div className="border-t border-border px-4 py-3">
          <p className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground mb-2">
            {group.categoryHeading ?? "By Category"}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {group.categoryChips.map((chip) => (
              <Link
                key={chip.href}
                href={chip.href}
                onClick={onClose}
                className="text-xs px-2.5 py-1 rounded-full bg-muted text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              >
                {chip.label}
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Desktop Nav Item ────────────────────────────────────────────────────────

function DesktopNavItem({
  group,
  showDarkStyle,
}: {
  group: NavDropdownGroup;
  showDarkStyle: boolean;
}) {
  const [open, setOpen] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = `nav-panel-${group.label.toLowerCase().replace(/\s+/g, "-")}`;

  const mouseOverRef = useRef(false);

  // Hover is a mouse affordance: a touch tap also fires pointerenter, and
  // opening on it would let the tap's click close the menu again.
  const handleEnter = useCallback((event: ReactPointerEvent) => {
    if (event.pointerType !== "mouse") return;
    mouseOverRef.current = true;
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    setOpen(true);
  }, []);

  const handleLeave = useCallback((event: ReactPointerEvent) => {
    if (event.pointerType !== "mouse") return;
    mouseOverRef.current = false;
    timeoutRef.current = setTimeout(() => setOpen(false), 150);
  }, []);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, []);

  // The panel previously closed on mouse-leave only: no Escape, no
  // outside-click, no focus return — so a keyboard user could open it and had
  // no way to dismiss it without tabbing through every link inside.
  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };

    // Pointer-down outside and focus leaving the group are the same condition:
    // the interaction moved somewhere this menu doesn't own.
    const handleInteractionOutside = (event: Event) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handleInteractionOutside);
    document.addEventListener("focusin", handleInteractionOutside);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handleInteractionOutside);
      document.removeEventListener("focusin", handleInteractionOutside);
    };
  }, [open]);

  return (
    <div
      ref={containerRef}
      className="relative"
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
    >
      <button
        ref={triggerRef}
        className={`inline-flex items-center gap-1 px-2 xl:px-3 py-2 text-sm font-medium rounded-lg transition-colors ${
          showDarkStyle
            ? "text-white hover:bg-white/10"
            : "text-foreground hover:bg-muted"
        }`}
        // Under a hovering mouse a click keeps the menu open; touch and keyboard toggle.
        onClick={() => setOpen((prev) => mouseOverRef.current || !prev)}
        aria-expanded={open}
        aria-haspopup="true"
        aria-controls={open ? panelId : undefined}
      >
        {group.label}
        <ChevronDown
          className={`w-3.5 h-3.5 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <DesktopDropdownPanel
          group={group}
          panelId={panelId}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

// ─── Main Navbar ─────────────────────────────────────────────────────────────

const Navbar = () => {
  const pathname = useChromePathname();
  // The root layout is static (#932), so the session hydrates client-side here,
  // which makes the whole gap between FCP and this bar settling the /api/auth
  // round trip itself. `useRememberedAuth` fills that gap with the last resolved
  // shape (adopted before paint, never during render — hydration must match) and
  // the real session overwrites it the moment it lands.
  const { data: session, isPending } = useSession();
  const remembered = useRememberedAuth();
  const authView = resolveAuthView({
    isPending,
    user: session?.user,
    remembered,
  });
  const isAuthedView = authView.mode === "authed";
  const [isOpen, setIsOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const remoteFacets = useDashboardFacets(
    session?.user,
    accountMenuOpen || isOpen,
  );
  const [isScrolled, setIsScrolled] = useState(false);
  const { isVisible: isAnnouncementVisible } = useAnnouncementBar();

  // Route lists live in lib/navigation/public-chrome.ts — they were duplicated
  // across Navbar/Footer/HeaderSpacer and had already drifted.
  const darkHero = hasDarkHero(pathname);

  const closeMenu = () => setIsOpen(false);

  useEffect(() => {
    const checkScroll = () => setIsScrolled(window.scrollY > 50);
    checkScroll();
    window.addEventListener("scroll", checkScroll);
    return () => window.removeEventListener("scroll", checkScroll);
  }, []);

  // The drawer locks page scroll, so it must not survive into the desktop layout.
  useEffect(() => {
    if (!isOpen) return;
    const desktop = window.matchMedia("(min-width: 1024px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setIsOpen(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [isOpen]);

  if (isChromeHidden(pathname)) return null;

  const handleSignOut = async () => {
    // signOutEverywhere keeps the #248 SDK-free disconnect path internally.
    await signOutEverywhere("/auth/signin");
    closeMenu();
  };

  const { links: facetLinks, loading: facetsLoading } = accountFacetLinks(
    session?.user ?? {},
    remoteFacets,
  );
  const baseLinks = accountBaseLinks(session?.user ?? {});

  const getUserImage = () => {
    return authView.image && authView.image !== ""
      ? authView.image
      : defaultUserImage;
  };

  const showDarkStyle = darkHero && !isScrolled;

  return (
    <>
      {/* Main Navbar */}
      <nav
        className={`fixed w-full z-[1000] transition-all duration-300 ${
          showDarkStyle
            ? "bg-transparent"
            : "bg-background/90 backdrop-blur-xl border-b border-border shadow-sm"
        }`}
        style={{
          top: `calc(var(--maintenance-banner-height, 0px) + ${isAnnouncementVisible ? "var(--announcement-bar-height, 0px)" : "0px"})`,
        }}
      >
        {/* Full-width gutters, so the logo and account stay on the page edges at
            any zoom. The widest gutter starts at xl, one step after the page
            content's: the desktop bar is already tight between lg and xl. */}
        <div className="w-full px-4 md:px-8 xl:px-12">
          <div
            className="flex justify-between items-center"
            style={{ height: "var(--navbar-height)" }}
          >
            {/* Logo */}
            <Link href="/" className="flex-shrink-0">
              <div className="flex h-10 md:h-12 w-32 md:w-40 items-center">
                <BrandWordmark
                  size="nav"
                  tone={showDarkStyle ? "inverse" : "default"}
                />
              </div>
            </Link>

            {/* Desktop Navigation */}
            <div className="hidden lg:flex items-center gap-0.5">
              {isAuthedView && (
                <Link href="/dashboard">
                  <Button
                    variant="ghost"
                    className={`font-medium lg:px-3 xl:px-4 ${showDarkStyle ? "text-white hover:bg-white/10" : "text-foreground hover:bg-muted"}`}
                  >
                    Dashboard
                  </Button>
                </Link>
              )}

              {NAV_GROUPS.map((group) => (
                <DesktopNavItem
                  key={group.label}
                  group={group}
                  showDarkStyle={showDarkStyle}
                />
              ))}

              {NAV_FLAT_LINKS.map((link) => (
                <Button
                  key={link.href}
                  asChild
                  variant="ghost"
                  className={`font-medium lg:px-3 xl:px-4 ${showDarkStyle ? "text-white hover:bg-white/10" : "text-foreground hover:bg-muted"}`}
                >
                  <Link href={link.href}>{link.label}</Link>
                </Button>
              ))}
            </div>

            {/* Desktop Auth / CTA Buttons */}
            <div className="hidden lg:flex items-center gap-3">
              {authView.mode === "unknown" ? (
                <div className="flex items-center gap-3">
                  <Skeleton className="h-9 w-9 rounded-full" />
                  <Skeleton className="h-9 w-28 rounded-md" />
                </div>
              ) : isAuthedView ? (
                <DropdownMenu
                  open={accountMenuOpen}
                  onOpenChange={setAccountMenuOpen}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="Account menu"
                      className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Avatar className="h-9 w-9 border-2 border-zinc-200 hover:border-zinc-400 transition-colors cursor-pointer">
                        <AvatarImage src={getUserImage()} alt="Profile" />
                        <AvatarFallback className="bg-zinc-900 text-white text-sm">
                          {authView.name?.charAt(0) ?? "U"}
                        </AvatarFallback>
                      </Avatar>
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    {authView.name && (
                      <>
                        <DropdownMenuLabel className="truncate">
                          {authView.name}
                        </DropdownMenuLabel>
                        <DropdownMenuSeparator />
                      </>
                    )}
                    {facetLinks.map((link) => (
                      <DropdownMenuItem key={link.key} asChild>
                        <Link href={link.href}>{link.label}</Link>
                      </DropdownMenuItem>
                    ))}
                    {facetsLoading && (
                      <output
                        aria-label="Loading dashboards"
                        className="block px-2 py-1.5"
                      >
                        <Skeleton className="h-4 w-32" />
                      </output>
                    )}
                    <DropdownMenuSeparator />
                    {baseLinks.map((link) => (
                      <DropdownMenuItem key={link.key} asChild>
                        <Link href={link.href}>{link.label}</Link>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={handleSignOut}>
                      Sign out
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <>
                  <Button
                    asChild
                    variant="ghost"
                    className={`font-medium ${showDarkStyle ? "text-white hover:bg-white/10" : "text-foreground hover:bg-muted"}`}
                  >
                    <Link href="/auth/signin">Sign in</Link>
                  </Button>
                  <Button
                    asChild
                    className={`font-medium ${showDarkStyle ? "bg-white text-zinc-900 hover:bg-zinc-200" : ""}`}
                  >
                    <Link href="/auth/signup">Join free</Link>
                  </Button>
                </>
              )}
            </div>

            {/* Mobile drawer: a Sheet, for Escape, focus trap and scroll lock */}
            <Sheet open={isOpen} onOpenChange={setIsOpen}>
              <SheetTrigger asChild>
                <button
                  type="button"
                  aria-label="Toggle Navigation"
                  className={`lg:hidden p-2 rounded-lg transition-colors ${
                    showDarkStyle
                      ? "text-white hover:bg-white/10"
                      : "text-foreground hover:bg-muted"
                  }`}
                >
                  <Menu className="w-6 h-6" />
                </button>
              </SheetTrigger>
              <SheetContent
                side="left"
                hideClose
                aria-describedby={undefined}
                className="flex w-[85%] flex-col gap-0 border-zinc-800 bg-zinc-950 p-0 safe-top safe-bottom safe-left lg:hidden"
              >
                <SheetTitle className="sr-only">Menu</SheetTitle>
                <div className="flex shrink-0 justify-between items-center p-5 border-b border-zinc-800">
                  <div className="flex h-8 w-28 items-center">
                    <BrandWordmark size="sm" tone="inverse" />
                  </div>
                  <SheetClose
                    aria-label="Close menu"
                    className="w-9 h-9 flex items-center justify-center rounded-full bg-zinc-800 hover:bg-zinc-700 transition-colors text-white"
                  >
                    <X className="w-5 h-5" />
                  </SheetClose>
                </div>

                <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
                  {isAuthedView && (
                    <Link
                      href="/dashboard"
                      className="flex items-center gap-3 px-4 py-3 rounded-xl text-white hover:bg-zinc-800 transition-colors mb-1"
                      onClick={closeMenu}
                    >
                      <span className="font-medium">Dashboard</span>
                    </Link>
                  )}

                  <Accordion type="multiple" className="w-full">
                    {NAV_GROUPS.map((group) => (
                      <AccordionItem
                        key={group.label}
                        value={group.label}
                        className="border-b border-zinc-800"
                      >
                        <AccordionTrigger className="text-white hover:no-underline px-4 py-3">
                          {group.label}
                        </AccordionTrigger>
                        <AccordionContent className="px-2 pb-2">
                          <div className="space-y-1">
                            {group.columns.map((column) => (
                              <div key={column.heading}>
                                {/* Column headings only earn their space when
                                  there's more than one column to separate. */}
                                {group.columns.length > 1 && (
                                  <p className="text-[10px] font-medium uppercase tracking-wider text-zinc-400 px-4 pt-2 pb-1">
                                    {column.heading}
                                  </p>
                                )}
                                {column.items.map((item) => (
                                  <Link
                                    key={item.href}
                                    href={item.href}
                                    onClick={closeMenu}
                                    className="block px-4 py-2.5 rounded-lg transition-colors hover:bg-zinc-800"
                                  >
                                    <span className="block text-sm font-medium text-white">
                                      {item.label}
                                    </span>
                                    <span className="text-xs text-zinc-400 mt-0.5 block">
                                      {item.description}
                                    </span>
                                  </Link>
                                ))}
                              </div>
                            ))}

                            {/* Category chips on mobile */}
                            {group.categoryChips &&
                              group.categoryChips.length > 0 && (
                                <div className="px-4 pt-2">
                                  <p className="text-[10px] font-medium uppercase tracking-wider text-zinc-400 mb-2">
                                    {group.categoryHeading ?? "By Category"}
                                  </p>
                                  <div className="flex flex-wrap gap-1.5">
                                    {group.categoryChips.map((chip) => (
                                      <Link
                                        key={chip.href}
                                        href={chip.href}
                                        onClick={closeMenu}
                                        className="text-xs px-2.5 py-1 rounded-full bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-white transition-colors"
                                      >
                                        {chip.label}
                                      </Link>
                                    ))}
                                  </div>
                                </div>
                              )}
                          </div>
                        </AccordionContent>
                      </AccordionItem>
                    ))}
                  </Accordion>

                  {NAV_FLAT_LINKS.map((link) => (
                    <Link
                      key={link.href}
                      href={link.href}
                      className="flex items-center gap-3 px-4 py-3 rounded-xl text-white hover:bg-zinc-800 transition-colors mt-1"
                      onClick={closeMenu}
                    >
                      <span className="font-medium">{link.label}</span>
                    </Link>
                  ))}
                  {isAuthedView && (
                    <div className="mt-4 border-t border-zinc-800 pt-4">
                      <div className="flex items-center gap-3 px-2 pb-3">
                        <Avatar className="h-10 w-10 border border-zinc-700">
                          <AvatarImage src={getUserImage()} alt="Profile" />
                          <AvatarFallback className="bg-zinc-800 text-white">
                            {authView.name?.charAt(0) ?? "U"}
                          </AvatarFallback>
                        </Avatar>
                        <span className="text-white font-medium text-sm truncate">
                          {authView.name}
                        </span>
                      </div>
                      <ul aria-label="Account" className="space-y-1">
                        {[...facetLinks, ...baseLinks].map((link) => (
                          <li key={link.key}>
                            <Link
                              href={link.href}
                              onClick={closeMenu}
                              className="block rounded-md px-2 py-2 text-sm text-zinc-200 hover:bg-white/10"
                            >
                              {link.label}
                            </Link>
                          </li>
                        ))}
                        {facetsLoading && (
                          <li className="px-2 py-2">
                            <output aria-label="Loading dashboards">
                              <Skeleton className="h-4 w-32" />
                            </output>
                          </li>
                        )}
                        <li>
                          <Button
                            variant="ghost"
                            onClick={handleSignOut}
                            className="h-auto w-full justify-start px-2 py-2 text-sm text-red-400 hover:text-red-300 hover:bg-red-500/10"
                          >
                            Sign out
                          </Button>
                        </li>
                      </ul>
                    </div>
                  )}
                </div>

                {!isAuthedView && (
                  <div className="shrink-0 p-5 border-t border-zinc-800 bg-zinc-900">
                    {authView.mode === "unknown" ? (
                      <div className="flex items-center gap-3">
                        <Skeleton className="h-10 w-10 rounded-full" />
                        <Skeleton className="h-4 w-32 rounded" />
                      </div>
                    ) : (
                      <div className="flex flex-col gap-2">
                        <Button
                          asChild
                          className="w-full bg-white text-zinc-900 hover:bg-zinc-200"
                        >
                          <Link href="/auth/signup" onClick={closeMenu}>
                            Join free
                          </Link>
                        </Button>
                        <Button
                          asChild
                          variant="ghost"
                          className="w-full text-white hover:bg-zinc-800 hover:text-white"
                        >
                          <Link href="/auth/signin" onClick={closeMenu}>
                            Sign in
                          </Link>
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </SheetContent>
            </Sheet>
          </div>
        </div>
      </nav>
    </>
  );
};

export default Navbar;
