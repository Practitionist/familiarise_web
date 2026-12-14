"use client";

import {
  forwardRef,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
} from "react";
import { X, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useAnnouncementBar } from "@/providers/AnnouncementBarProvider";
import { useActiveAnnouncements } from "@/hooks/useActiveAnnouncements";
import { cn } from "@/utils/tailwind";

const STORAGE_KEY_PREFIX = "announcement_closed_";

/** What the banner shows of an announcement. */
export interface AnnouncementBannerContent {
  content: string;
  backgroundColor?: string | null;
  textColor?: string | null;
  linkUrl?: string | null;
  linkText?: string | null;
}

type AnnouncementBannerProps = ComponentPropsWithoutRef<"div"> & {
  announcement: AnnouncementBannerContent;
  /** Absent in a preview: the link and the close button are then shown but do nothing. */
  onClose?: () => void;
};

const LINK_CLASS =
  "inline-flex items-center gap-1 ml-2 underline hover:no-underline";

/** The banner itself, as every visitor sees it; the site bar positions it and the admin form previews it. */
export const AnnouncementBanner = forwardRef<
  HTMLDivElement,
  AnnouncementBannerProps
>(function AnnouncementBanner(
  { announcement, onClose, className, ...rest },
  ref,
) {
  const backgroundColor = announcement.backgroundColor || "#000000";
  const textColor = announcement.textColor || "#FFFFFF";
  const linkLabel = (
    <>
      {announcement.linkText || "Learn more"}
      <ExternalLink className="w-3 h-3" />
    </>
  );
  return (
    <div
      ref={ref}
      {...rest}
      className={cn(
        "w-full text-center py-2.5 flex items-center justify-center gap-4 px-4",
        className,
      )}
      style={{ backgroundColor, color: textColor }}
    >
      <span className="flex-1 text-center text-sm">
        {announcement.content}
        {announcement.linkUrl && onClose && (
          <Link
            href={announcement.linkUrl}
            className={LINK_CLASS}
            style={{ color: textColor }}
          >
            {linkLabel}
          </Link>
        )}
        {announcement.linkUrl && !onClose && (
          <span className={LINK_CLASS} style={{ color: textColor }}>
            {linkLabel}
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={onClose}
        disabled={!onClose}
        className="p-1 hover:bg-white/20 rounded transition-colors flex-shrink-0"
        aria-label="Close announcement"
        style={{ color: textColor }}
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
});

const AnnouncementBar = () => {
  const [closedIds, setClosedIds] = useState<Set<string>>(new Set());
  const [mounted, setMounted] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const { setVisible, setHeight } = useAnnouncementBar();

  const { data: announcements = [] } = useActiveAnnouncements();

  // Load closed announcements from localStorage on mount
  useEffect(() => {
    const closed = new Set<string>();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(STORAGE_KEY_PREFIX)) {
        const id = key.replace(STORAGE_KEY_PREFIX, "");
        closed.add(id);
      }
    }
    setClosedIds(closed);
    setMounted(true);
  }, []);

  // Filter out closed announcements
  const visibleAnnouncements = announcements.filter(
    (a) => !closedIds.has(a.id),
  );
  const announcement = visibleAnnouncements[0];

  // Update context visibility when announcement changes
  useEffect(() => {
    if (!mounted) return;
    setVisible(!!announcement);
  }, [announcement, mounted, setVisible]);

  // Measure actual height with ResizeObserver
  useEffect(() => {
    if (!barRef.current || !announcement) return;

    const observer = new ResizeObserver(([entry]) => {
      const h = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      setHeight(h);
    });

    observer.observe(barRef.current);
    return () => observer.disconnect();
  }, [setHeight, announcement]);

  // Clean up CSS var when unmounting without an announcement
  useEffect(() => {
    if (mounted && !announcement) {
      setHeight(0);
    }
  }, [mounted, announcement, setHeight]);

  const handleClose = useCallback(
    (id: string) => {
      localStorage.setItem(`${STORAGE_KEY_PREFIX}${id}`, "true");
      setClosedIds((prev) => {
        const newSet = new Set(prev);
        newSet.add(id);
        return newSet;
      });
      setVisible(false);
    },
    [setVisible],
  );

  // Don't render until mounted (prevents hydration mismatch)
  if (!mounted) return null;

  if (!announcement) return null;

  return (
    <AnnouncementBanner
      ref={barRef}
      data-announcement-bar
      announcement={announcement}
      onClose={() => handleClose(announcement.id)}
      className="pt-[max(0.625rem,env(safe-area-inset-top))] fixed top-maintenance z-[1001]"
    />
  );
};

export default AnnouncementBar;
