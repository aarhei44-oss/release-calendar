"use client";

import { useState, type KeyboardEvent } from "react";
import { ProfilesTab } from "./ProfilesTab";
import { UsersTab } from "./UsersTab";
import { SystemTab } from "./SystemTab";
import { ReviewTab } from "./ReviewTab";
import { TrafficTab } from "./TrafficTab";
import type {
  listPackagesWithInstalls,
  listUsers,
  listIngestRunHealth,
  listProviderHealth,
  getLastScheduledRun,
  listReviewQueue,
  listNewsSourceHealth,
  getTrafficReport,
} from "./actions";

type AdminTab = "profiles" | "users" | "system" | "review" | "traffic";

/** Split out of the component body so the Date.now() read isn't an inline impure call during render -- see SystemTab.tsx's hoursSince for the same pattern. */
function isCronStale(
  lastScheduledRun: Awaited<ReturnType<typeof getLastScheduledRun>>,
  scheduledRunStaleHours: number,
): boolean {
  if (!lastScheduledRun) return true;
  const hoursAgo = (Date.now() - new Date(lastScheduledRun.createdAt).getTime()) / (60 * 60 * 1000);
  return hoursAgo > scheduledRunStaleHours;
}

const TABS: { value: AdminTab; label: string }[] = [
  { value: "profiles", label: "Profiles" },
  { value: "users", label: "Users" },
  { value: "system", label: "System" },
  { value: "review", label: "Review" },
  { value: "traffic", label: "Traffic" },
];

type Props = {
  packages: Awaited<ReturnType<typeof listPackagesWithInstalls>>;
  users: Awaited<ReturnType<typeof listUsers>>;
  ingestRuns: Awaited<ReturnType<typeof listIngestRunHealth>>;
  providerHealth: Awaited<ReturnType<typeof listProviderHealth>>;
  providerStaleHours: number;
  lastScheduledRun: Awaited<ReturnType<typeof getLastScheduledRun>>;
  scheduledRunStaleHours: number;
  reviewQueue: Awaited<ReturnType<typeof listReviewQueue>>;
  newsSourceHealth: Awaited<ReturnType<typeof listNewsSourceHealth>>;
  traffic: Awaited<ReturnType<typeof getTrafficReport>>;
};

export function AdminTabs({
  packages,
  users,
  ingestRuns,
  providerHealth,
  providerStaleHours,
  lastScheduledRun,
  scheduledRunStaleHours,
  reviewQueue,
  newsSourceHealth,
  traffic,
}: Props) {
  const [active, setActive] = useState<AdminTab>("profiles");

  const openReviewCount = reviewQueue.length;
  const staleProviderCount = providerHealth.filter((provider) => provider.stale).length;
  const cronLooksStale = isCronStale(lastScheduledRun, scheduledRunStaleHours);

  const installOptions = packages.flatMap((pkg) =>
    pkg.installs.map((install) => ({
      id: install.id,
      label: `${pkg.name} (${install.installedVersion})`,
    })),
  );

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const currentIndex = TABS.findIndex((t) => t.value === active);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 1 : -1;
      setActive(TABS[(currentIndex + delta + TABS.length) % TABS.length].value);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(TABS[0].value);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(TABS[TABS.length - 1].value);
    }
  }

  return (
    <div className="flex flex-col gap-4 p-4">
      <div
        role="tablist"
        aria-label="Admin sections"
        className="flex gap-1 border-b border-gray-200"
        onKeyDown={handleKeyDown}
      >
        {TABS.map((tab) => {
          const isActive = tab.value === active;
          return (
            <button
              key={tab.value}
              id={`admin-tab-${tab.value}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={`admin-tabpanel-${tab.value}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => setActive(tab.value)}
              className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${
                isActive
                  ? "border-gray-900 text-gray-900"
                  : "border-transparent text-gray-500 hover:text-gray-800"
              }`}
            >
              {tab.label}
              {tab.value === "review" && openReviewCount > 0 && (
                <span
                  className="ml-1.5 rounded-full bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-800"
                  title={`${reviewQueue.length} ingest review item(s)`}
                >
                  {openReviewCount}
                  <span className="sr-only"> items awaiting review</span>
                </span>
              )}
              {tab.value === "system" && staleProviderCount > 0 && (
                <span
                  className="ml-1.5 rounded-full bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-800"
                  title={`${staleProviderCount} provider(s) have not returned data in ${providerStaleHours}h`}
                >
                  {staleProviderCount}
                  <span className="sr-only"> providers stale</span>
                </span>
              )}
              {tab.value === "system" && staleProviderCount === 0 && cronLooksStale && (
                <span
                  className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-900"
                  title={
                    lastScheduledRun
                      ? `No scheduled run in over ${scheduledRunStaleHours}h -- check the droplet's cron`
                      : "No scheduled run has ever completed -- check the droplet's cron"
                  }
                >
                  !<span className="sr-only"> scheduled run is overdue</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      {active === "profiles" && (
        <div
          id="admin-tabpanel-profiles"
          role="tabpanel"
          aria-labelledby="admin-tab-profiles"
          tabIndex={0}
        >
          <ProfilesTab packages={packages} />
        </div>
      )}
      {active === "users" && (
        <div
          id="admin-tabpanel-users"
          role="tabpanel"
          aria-labelledby="admin-tab-users"
          tabIndex={0}
        >
          <UsersTab users={users} />
        </div>
      )}
      {active === "system" && (
        <div
          id="admin-tabpanel-system"
          role="tabpanel"
          aria-labelledby="admin-tab-system"
          tabIndex={0}
        >
          <SystemTab
            installs={installOptions}
            ingestRuns={ingestRuns}
            providerHealth={providerHealth}
            providerStaleHours={providerStaleHours}
            lastScheduledRun={lastScheduledRun}
            scheduledRunStaleHours={scheduledRunStaleHours}
            newsSourceHealth={newsSourceHealth}
          />
        </div>
      )}
      {active === "review" && (
        <div
          id="admin-tabpanel-review"
          role="tabpanel"
          aria-labelledby="admin-tab-review"
          tabIndex={0}
        >
          <ReviewTab reviewQueue={reviewQueue} />
        </div>
      )}
      {active === "traffic" && (
        <div
          id="admin-tabpanel-traffic"
          role="tabpanel"
          aria-labelledby="admin-tab-traffic"
          tabIndex={0}
        >
          <TrafficTab initialReport={traffic} />
        </div>
      )}
    </div>
  );
}
