"use client";

import { useState, useTransition } from "react";
import { getTrafficReport } from "./actions";

type Report = Awaited<ReturnType<typeof getTrafficReport>>;

const RANGES = [7, 30, 90] as const;
const NUMBER = new Intl.NumberFormat("en-US");

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md border border-gray-200 p-3" title={hint}>
      <div className="text-xs uppercase text-gray-500">{label}</div>
      <div className="text-2xl font-semibold text-gray-900">{value}</div>
    </div>
  );
}

function RankedTable({
  title,
  rows,
  emptyText,
}: {
  title: string;
  rows: { label: string; views: number }[];
  emptyText: string;
}) {
  const total = rows.reduce((sum, r) => sum + r.views, 0);
  return (
    <div>
      <h3 className="mb-1 text-sm font-medium text-gray-700">{title}</h3>
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-gray-200 text-xs uppercase text-gray-500">
            <th className="py-2">Name</th>
            <th className="text-right">Views</th>
            <th className="text-right">Share</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-b border-gray-100">
              <td className="max-w-xs truncate py-1.5" title={row.label}>
                {row.label}
              </td>
              <td className="text-right tabular-nums">{NUMBER.format(row.views)}</td>
              <td className="text-right tabular-nums text-gray-500">{Math.round((row.views / total) * 100)}%</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={3} className="py-4 text-center text-gray-500">
                {emptyText}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Views per day. One series, so one hue and no legend; the table below the chart carries the exact numbers. */
function DailyChart({ daily }: { daily: Report["daily"] }) {
  const max = Math.max(1, ...daily.map((d) => d.views));
  return (
    <div>
      <div className="flex h-40 items-end gap-0.5 border-b border-gray-200" role="img" aria-label="Page views per day">
        {daily.map((d) => (
          <div
            key={d.day}
            className="group flex h-full min-w-0 flex-1 items-end"
            title={`${d.day}: ${NUMBER.format(d.views)} views, ${NUMBER.format(d.visitors)} visitors`}
          >
            <div
              className="w-full rounded-t-sm bg-blue-600 group-hover:bg-blue-800"
              style={{ height: `${(d.views / max) * 100}%`, minHeight: d.views > 0 ? 2 : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-gray-500">
        <span>{daily[0]?.day}</span>
        <span>peak {NUMBER.format(max === 1 && daily.every((d) => d.views === 0) ? 0 : max)} views/day</span>
        <span>{daily[daily.length - 1]?.day}</span>
      </div>
    </div>
  );
}

export function TrafficTab({ initialReport }: { initialReport: Report }) {
  const [report, setReport] = useState(initialReport);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function selectRange(days: number) {
    setError(null);
    startTransition(async () => {
      try {
        setReport(await getTrafficReport(days));
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not load the report.");
      }
    });
  }

  const { totals, daily } = report;

  return (
    <div className="flex flex-col gap-6" aria-busy={isPending}>
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Date range" className="flex gap-1">
          {RANGES.map((days) => (
            <button
              key={days}
              type="button"
              disabled={isPending}
              aria-pressed={report.days === days}
              onClick={() => selectRange(days)}
              className={`rounded-md border px-3 py-1 text-sm disabled:opacity-50 ${
                report.days === days ? "border-gray-900 bg-gray-900 text-white" : "border-gray-300 hover:bg-gray-100"
              }`}
            >
              {days} days
            </button>
          ))}
        </div>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Page views" value={NUMBER.format(totals.views)} />
        <Stat
          label="Visitor-days"
          value={NUMBER.format(totals.visitorDays)}
          hint="Distinct visitors per day, summed. Visitor IDs reset daily, so someone who returns on three days counts three times."
        />
        <Stat
          label="Views per visitor-day"
          value={totals.visitorDays === 0 ? "—" : (totals.views / totals.visitorDays).toFixed(1)}
        />
        <Stat label="Signed-in views" value={`${Math.round(totals.signedInShare * 100)}%`} />
      </div>

      <div>
        <h3 className="mb-1 text-sm font-medium text-gray-700">Page views per day</h3>
        <DailyChart daily={daily} />
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-gray-600">Show as table</summary>
          <table className="mt-1 w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs uppercase text-gray-500">
                <th className="py-2">Day</th>
                <th className="text-right">Views</th>
                <th className="text-right">Visitors</th>
              </tr>
            </thead>
            <tbody>
              {[...daily].reverse().map((d) => (
                <tr key={d.day} className="border-b border-gray-100">
                  <td className="py-1">{d.day}</td>
                  <td className="text-right tabular-nums">{NUMBER.format(d.views)}</td>
                  <td className="text-right tabular-nums">{NUMBER.format(d.visitors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <RankedTable
          title="Top pages"
          rows={report.topPages.map((p) => ({ label: p.path, views: p.views }))}
          emptyText="No page views recorded in this range."
        />
        <RankedTable
          title="Top referrers"
          rows={report.topReferrers.map((r) => ({ label: r.host, views: r.views }))}
          emptyText="No external referrers in this range (direct visits aren't listed)."
        />
        <RankedTable
          title="Devices"
          rows={report.devices.map((d) => ({ label: d.device, views: d.views }))}
          emptyText="No page views recorded in this range."
        />
      </div>

      <p className="text-xs text-gray-500">
        First-party and cookieless: counted by a small beacon on each page, so bots, ad-blocked browsers, and visitors
        with Do Not Track or Global Privacy Control are not included, and neither are admin sessions. Treat these as a
        floor, not an exact count. Rows are kept for 90 days and hold no IP address or user agent.
      </p>
    </div>
  );
}
