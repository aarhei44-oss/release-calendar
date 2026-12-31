"use client";

import { useEffect, useRef, useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { getDateNotices, markDateNoticesDisplayed } from "./actions";

type Notice = Awaited<ReturnType<typeof getDateNotices>>[number];

type Props = {
  /** Something is open on top of the page, so the banner can't be seen yet. */
  covered: boolean;
  hrefFor: (eventId: string) => string;
  onOpenEvent: (eventId: string) => void;
};

/**
 * Tells a follower, once, that dates they follow have moved.
 *
 * It fetches its own notices instead of receiving them with the page, because a
 * page can be prefetched, or restored from the router's cache after the notices
 * were already seen. They count as shown only when the browser reports the
 * banner on screen with nothing over it, which it never does for a background tab.
 */
export function DateNoticeBanner({ covered, hrefFor, onOpenEvent }: Props) {
  const [notices, setNotices] = useState<Notice[]>([]);
  const banner = useRef<HTMLElement>(null);
  const reported = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let started = false;
    function load() {
      if (started || document.visibilityState !== "visible") return;
      started = true;
      getDateNotices().then(
        (found) => {
          if (!cancelled) setNotices(found);
        },
        () => {}, // Still unseen, so the next visit shows them.
      );
    }
    load();
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  useEffect(() => {
    if (covered || reported.current || notices.length === 0 || !banner.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (reported.current || !entries.some((entry) => entry.isIntersecting)) return;
      reported.current = true;
      observer.disconnect();
      markDateNoticesDisplayed(notices.map(({ id, updatedAt }) => ({ id, updatedAt }))).catch(() => {});
    });
    observer.observe(banner.current);
    return () => observer.disconnect();
  }, [covered, notices]);

  if (notices.length === 0) return null;

  return (
    <section
      ref={banner}
      role="status"
      data-testid="date-notice-banner"
      className="mx-4 mt-4 flex shrink-0 items-start gap-3 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-100"
    >
      <CalendarClock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {notices.length === 1 ? "An event you follow has moved" : `${notices.length} events you follow have moved`}
        </p>
        <ul className="mt-1 flex max-h-32 flex-col gap-1 overflow-y-auto">
          {notices.map((notice) => (
            <li key={notice.id}>
              <a
                href={hrefFor(notice.eventId)}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                  event.preventDefault();
                  onOpenEvent(notice.eventId);
                }}
                className="font-medium underline hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                {notice.title}
              </a>
              : {notice.oldDate} <span aria-hidden="true">→</span>
              <span className="sr-only">to</span> {notice.newDate}
            </li>
          ))}
        </ul>
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => setNotices([])}
        className="shrink-0 rounded text-blue-700 hover:text-blue-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-blue-300 dark:hover:text-blue-100"
      >
        <X className="h-4 w-4" />
      </button>
    </section>
  );
}
