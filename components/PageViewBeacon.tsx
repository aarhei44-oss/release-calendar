"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/**
 * Reports one page view per route change to /api/track. Honors Do Not Track and
 * Global Privacy Control. The referrer is sent only for the visit's first page;
 * later navigations are internal and carry none.
 */
export function PageViewBeacon() {
  const pathname = usePathname();
  const isFirstView = useRef(true);

  useEffect(() => {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (nav.doNotTrack === "1" || nav.globalPrivacyControl) return;
    const referrer = isFirstView.current ? document.referrer : "";
    isFirstView.current = false;
    try {
      nav.sendBeacon("/api/track", new Blob([JSON.stringify({ path: pathname, referrer })], { type: "application/json" }));
    } catch {
      // Analytics must never surface an error to the visitor.
    }
  }, [pathname]);

  return null;
}
