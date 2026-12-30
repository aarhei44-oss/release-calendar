import {
  listPackagesWithInstalls,
  listUsers,
  listIngestRunHealth,
  listProviderHealth,
  getLastScheduledRun,
  listDecisionLog,
  listNewsSourceHealth,
  listCoverageGaps,
  getTrafficReport,
} from "./actions";
import { PROVIDER_STALE_HOURS, SCHEDULED_RUN_STALE_HOURS } from "@/data/admin/adminRepo";
import { AdminTabs } from "./AdminTabs";

export default async function AdminPage() {
  const [packages, users, ingestRuns, providerHealth, lastScheduledRun, decisionLog, newsSourceHealth, coverageGaps, traffic] =
    await Promise.all([
      listPackagesWithInstalls(),
      listUsers(),
      // Supersedes the old listScanRuns() call: this returns the same ScanRun
      // rows plus each run's per-provider outcome, which is what the System
      // tab now renders. listScanRuns stays exported for anything else that
      // wants the bare list.
      listIngestRunHealth(),
      listProviderHealth(),
      getLastScheduledRun(),
      listDecisionLog(),
      listNewsSourceHealth(),
      listCoverageGaps(),
      getTrafficReport(30),
    ]);

  return (
    <AdminTabs
      packages={packages}
      users={users}
      ingestRuns={ingestRuns}
      providerHealth={providerHealth}
      providerStaleHours={PROVIDER_STALE_HOURS}
      lastScheduledRun={lastScheduledRun}
      scheduledRunStaleHours={SCHEDULED_RUN_STALE_HOURS}
      decisionLog={decisionLog}
      newsSourceHealth={newsSourceHealth}
      coverageGaps={coverageGaps}
      traffic={traffic}
    />
  );
}
