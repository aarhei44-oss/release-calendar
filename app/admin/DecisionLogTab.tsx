import Link from "next/link";
import type { listDecisionLog } from "./actions";

type DecisionLog = Awaited<ReturnType<typeof listDecisionLog>>;
type LogItem = DecisionLog[number];
type StoredDate = LogItem["claims"][number]["date"];

const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const STAMP_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const REASON_COPY: Record<string, string> = {
  CONFLICT: "Sources disagree about the date",
  LARGE_SHIFT: "Date moved more than 14 days",
  REMOVED_FROM_OFFICIAL: "Gone from the official page",
};

const TIER_STYLES: Record<string, string> = {
  OFFICIAL: "bg-green-100 text-green-800",
  RETAILER: "bg-blue-100 text-blue-800",
  COMMUNITY: "bg-gray-100 text-gray-700",
  SPECULATIVE: "bg-amber-100 text-amber-900",
};

/** Takes both a stored (string) date and a live one from the event row. */
function formatDate(date: StoredDate | LogItem["currentDate"]): string {
  if (!date) return "no date";
  switch (date.kind) {
    case "EXACT":
      return DATE_FORMATTER.format(new Date(date.date));
    case "RANGE":
    case "WINDOW":
      return `${DATE_FORMATTER.format(new Date(date.start))} – ${DATE_FORMATTER.format(new Date(date.end))}`;
    case "TBD":
      return "no date";
  }
}

/** A read-only log: the pipeline opens and closes every row itself, so there is nothing here to act on. */
export function DecisionLogTab({ items }: { items: DecisionLog }) {
  const open = items.filter((item) => item.resolvedAt === null);
  const ended = items.filter((item) => item.resolvedAt !== null);

  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm text-gray-600">
        What the system decided about doubtful dates, and why. Nothing here waits for anyone: conflicts go to the official
        source, then to the date most sources agree on, and a move of more than 14 days applies once it has stood for 3.
      </p>
      <LogSection title="Now" items={open} empty="No doubtful dates right now." />
      <LogSection title="Ended" items={ended} empty="Nothing has ended yet." />
    </div>
  );
}

function LogSection({ title, items, empty }: { title: string; items: DecisionLog; empty: string }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-medium text-gray-700">{title}</h3>
      {items.length === 0 && <p className="text-sm text-gray-500">{empty}</p>}
      {items.map((item) => (
        <LogEntry key={item.id} item={item} />
      ))}
    </section>
  );
}

function LogEntry({ item }: { item: LogItem }) {
  return (
    <div className="rounded-md border border-gray-200 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-medium">{item.productSetName ?? "(unnamed set)"}</span>
          {item.productSetCode && <span className="text-gray-500"> [{item.productSetCode}]</span>}{" "}
          <span className="text-gray-500">
            · {item.gameName} · {item.eventType} · {item.eventRegion}
          </span>
        </div>
        <Link href={`/calendar?eventId=${item.eventId}`} className="text-xs text-blue-600 hover:underline">
          View in calendar
        </Link>
      </div>

      <p className="mt-1 text-xs text-gray-500">
        {REASON_COPY[item.reason] ?? "Other"} · since {STAMP_FORMATTER.format(new Date(item.createdAt))}
        {item.resolvedAt && <> · ended {STAMP_FORMATTER.format(new Date(item.resolvedAt))}</>}
      </p>

      {item.summary && <p className="mt-2 text-gray-800">{item.summary}</p>}
      {item.resolvedNote && <p className="mt-2 text-gray-800">{item.resolvedNote}</p>}

      <p className="mt-2 text-gray-700">
        Showing now: <span className="font-medium">{formatDate(item.currentDate)}</span> · {item.eventStatus}
        {item.isManualOverride && (
          <span className="ml-2 rounded bg-blue-100 px-1.5 py-0.5 text-xs font-medium text-blue-800">manually pinned</span>
        )}
      </p>

      {item.claims.length > 0 && (
        <div className="overflow-x-auto">
          <table className="mt-2 w-full text-left text-xs">
            <caption className="sr-only">What each source said</caption>
            <thead>
              <tr className="border-b border-gray-200 uppercase text-gray-500">
                <th className="py-1">Source</th>
                <th>Tier</th>
                <th>Date</th>
                <th>Held</th>
                <th>Last read</th>
              </tr>
            </thead>
            <tbody>
              {item.claims.map((claim) => (
                <tr key={claim.index} className="border-b border-gray-100">
                  <td className="py-1 font-medium">
                    {claim.url ? (
                      <a href={claim.url} target="_blank" rel="noopener noreferrer" className="underline">
                        {claim.origin}
                      </a>
                    ) : (
                      claim.origin
                    )}
                  </td>
                  <td>
                    <span
                      className={`rounded px-1.5 py-0.5 font-medium ${TIER_STYLES[claim.tier] ?? "bg-gray-100 text-gray-700"}`}
                    >
                      {claim.tier}
                    </span>
                  </td>
                  <td>{formatDate(claim.date)}</td>
                  <td>{claim.heldDays === null ? "—" : `${claim.heldDays} day(s)`}</td>
                  <td>{STAMP_FORMATTER.format(new Date(claim.lastSeenAt))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
