# Ingestion v2 — rebuild status and handoff

Rebuild of how release dates enter the system, replacing the v1 crawler in
`lib/crawler/`. Started 2026-09-04.

**Update 2026-09-05: v2 is live in production, ahead of the plan below.**
Per explicit site-owner instruction, the golden-set/shadow-run validation in
"Then — cutover (Phase 6)" was skipped rather than done first: `ProductSet`
data was wiped in production (migration
`20260905065243_require_product_set_code`, cascading to every dependent row
including user-generated follows/notes/reactions -- confirmed acceptable
before running it), v2 was run manually per-game and then all-scope against
real production data, two real bugs it surfaced were fixed (`ProviderRun`
.candidates always 0; a scan-run-crashing collision on tcgcsv's ambiguous
"POP"/"PR" codes), and a nightly cron (`ops/trigger-ingest.sh`, 20:30 UTC,
installed on the droplet, not deploy-pipeline-managed) now drives it going
forward. **v1's in-process scheduler is disabled** (`CRAWLER_SCHEDULE=0` in
production's `.env`) so the two pipelines can no longer both write to
`ProductSet`/`ReleaseEvent` on their own schedules. `lib/crawler/` itself is
untouched and still present -- this is not the Phase 6 code deletion, just
its trigering turned off -- so rolling back to v1 is still possible by
reverting `CRAWLER_SCHEDULE`. The golden-set fixture (Phase 6 item 1) and a
retroactive audit of what actually published were **not** done; do that
before trusting the calendar's current contents blindly.

**Update 2026-09-07: Phase 6 cutover complete.** `lib/crawler/` and
`data/crawler/crawlerRepo.ts` are deleted -- not just disabled -- so rolling
back to v1 is no longer possible (the golden-set/shadow-run validation this
plan originally wanted before doing that was, per the 2026-09-05 update
above, never done; the site owner accepted v2's live track record instead).
Four things v1's code was still quietly load-bearing for were extracted into
`lib/ingest/` first, since deleting them outright would have broken v2 too:
- `acquireJobLock`/`releaseJobLock`/`getInstallsForScan` and a new
  `getChangeContextForEvents` -> `data/ingest/ingestRepo.ts` (job locking and
  install lookup `orchestrate.ts`/`replay.ts` already depended on).
- `computeConfidenceAndStatus` -> `lib/ingest/confidence.ts` (`gate.ts`'s
  scoring).
- The ProductSet name-similarity half of `dedup.ts` (the date-proximity half,
  `findMatchingEvent`/`dispositionFor`, was genuinely v1-only and did not
  move) -> `lib/ingest/nameMatching.ts` (`identity.ts`'s name tier).
- `parseFlexibleDate` -> `lib/ingest/dateParsing.ts` (every provider in
  `lib/ingest/providers/*` delegates to it).
- `retention.ts`, wholesale -> `lib/ingest/retention.ts` (its cutoff logic is
  built around v2's own `FORWARD_WINDOW_DAYS`; despite living under
  `lib/crawler`, it was already v2's only purge mechanism, not v1's).

Also fixed as part of the same change: v1's `runScan` was the only caller of
`dispatchScanChangeNotifications` (the subscriber/event-follower "new
release"/"status changed" email+Discord alert) -- v2's orchestrator had no
equivalent call, so deleting v1 outright would have silently turned that
feature off. `lib/ingest/notifications.ts`'s `toScanChanges` now maps v2's
own per-run diff (`RunDiffChange`) onto the alert's `ScanChange` shape, and
`executeIngest` dispatches it after every live run (never from
`replayRun`/`retryRun` -- a replay must not re-fire alerts for a run that
already happened).

Admin surface changes: SystemTab's dedup-pass/release-lifecycle-pass buttons
and the merge/undo-merge feature are gone (v2's identity resolution doesn't
produce mergeable duplicates the way v1's dedup pass did, and there's
nothing left to act on since the code-migration wipe). ReviewTab's "v1
crawler" high-tier-contradiction list is gone too, leaving only the v2
review queue. "Trigger retention cleanup" and "Trigger manual rescan"
survive -- rescan now calls `lib/ingest/orchestrate.ts`'s `startIngest`
instead of v1's `runScan`.

**Update 2026-09-07: the golden set is abandoned, not deferred.** The site
owner's call: there is no golden set and there is not going to be one --
hand-verifying every upcoming release against publisher announcements is not
work this project can source, so a fixture built on it was never achievable.
Phase 6 items 1 and 2 below are struck for that reason, not skipped pending a
better moment; don't propose either again, and don't treat their absence as
an open risk to be raised each time this file is read. What replaces them is
what has actually been validating v2 all along: the gate's own rules, the
provider fixture tests in `tests/ingestProvider*.test.ts`, and the review
queue for what the gate can't decide.

**Update 2026-09-20: accuracy audit against the publishers' own pages.** A
one-off web-verified pass over every live event (161 in the 2026-09-20 backup)
found the shelf dates mostly right and the *derived* data mostly wrong. This is
not the golden set above, which stays abandoned: it was a single audit whose
findings were turned into rules and regression tests, not a maintained fixture.
Changes, each with the production row that motivated it:

- **Prerelease schedules apply only to products that have prereleases**
  (`PrereleaseSchedule.appliesTo`, `lib/ingest/prerelease.ts`). 27 of the 38
  derived rows in production were for events that do not exist -- Commander
  decks, the Secret Lair Zeta Set, One Piece starter decks, Yu-Gi-Oh! Winner's
  Packs, the Pokemon 30th Celebration. Magic's rule reads Scryfall's `set_type`
  (new `Candidate.productKind`, persisted in `ProductSet.meta.kind`, expansion
  and core only); the others read the code or name shape. Unknown means no.
- **Pokemon prereleases start on Saturday**, not Friday (Pitch Black: Sat
  2026-07-04 to 2026-07-12; Delta Reign: Sat 2026-10-24 to 2026-11-01). Slot
  keys are now `saturday-1`/`saturday-2`; the old rows are retracted by the
  derive pass on its first run.
- **Yu-Gi-Oh! keeps only the Sunday Sneak Peek.** The Saturday slot had no
  source. Retailer listings confirm the Sunday (Chaos Origins 2026-06-28,
  Beyond the Brave 2026-10-04).
- **Lorcana**: a numbered set's TCGplayer date is the local-store date, a week
  before the wide release (`tcgcsv.ts`). Emitted as a PRERELEASE claim plus a
  SHELF claim at +7 days, so Wikipedia can corroborate both.
- **Union Arena and One Piece "Release Event Cards" pools are dropped**
  (`tcgcsv.ts`), as Digimon's and Flesh and Blood's already were. UA's share
  their booster's code prefix and were dragging UE20BT and UE22BT a week early.
- **Magic Art Series takes its parent set's date** (`tcgcsv.ts`): Art Series:
  The Hobbit was dated 2026-11-13 against the real 2026-08-14.
- **Riftbound: first Release/Pre-Rift/code wins** and a second `3-Letter Code`
  ends the read (`playriftbound.ts`). Legacy's section contains an h3 for
  Proving Grounds, 2nd Edition (PG2, 2027-02-19) that the old last-wins loop
  read as Legacy's own date. G5 held the right date by luck of two other
  origins disagreeing; it should not have been left to that.
- **A quoted short token is a placeholder name** (`identity.ts`): Bulbapedia's
  Japan-only `"FLO"`.
- **Release lifecycle** (`lib/ingest/releaseLifecycle.ts`): ANNOUNCED and
  CONFIRMED events with an EXACT/RANGE date whose last day is over become
  RELEASED. Nothing did this after v1 was deleted -- 81 of 161 events were in
  the past and none was RELEASED. The gate preserves RELEASED while sources
  restate the same past date (otherwise every night's diff would carry a status
  flip and fire a follower alert), and a derived prerelease anchored on a
  RELEASED shelf event stays. "Released" alerts go out only for shelf events
  that crossed their date in the last three days, never for history.

Found while verifying the first deploy in production, and fixed the same day:

- **Riftbound's roadmap article fell off Riot's announcements index** on
  2026-09-17 (the index lists only the latest dozen posts), so the provider
  yielded 0 candidates, silently, for four days. The slug is now pinned
  (`PINNED_ARTICLE_SLUGS`); add next year's roadmap there when Riot posts it.
- **G6 no longer treats narrowing a window as a shift.** An exact date inside a
  published window or range ("Q4 2026" -> 2026-10-16) was measured from the
  window's first day, so Lorcana's Hyperia City prerelease sat at "Q4" behind a
  review item with its real date unpublished.

Operational note for verifying a parser change in production: providers whose
payload hash is unchanged are not re-parsed, and the gate only weighs claims
observed in the current run, so a corrected parser does not take effect until
that provider's payload next changes -- and a two-origin correction (G2) needs
both to change in the same run. Deleting the provider's `ProviderEtag` row
forces the next run to refetch and re-parse. Each extra run also advances G3's
seven-run streak by one, so do not do this casually.

Known and deliberately not changed: (1) a lone RETAILER claim still publishes
after seven unchanged runs (G3), and TCGplayer's date is wrong for some
products (the Art Series and Union Arena cases above were both G3 publications);
each fix above removes a known cause rather than the class. (2) G5 holds the
*previously published* value on a conflict, so a wrong G3 date is not displaced
by a later, better-corroborated one until someone resolves the review item.
(3) Digimon's US dates are labelled GLOBAL; changing the region changes the
event key and would orphan follows. (4) Flesh and Blood has no prerelease rule:
one official data point (Usurp the Shadow Throne, Fri 2026-09-18 to Thu
2026-09-24) is not enough to encode one.

**Update 2026-12-31: evidence, matching and cleanup reworked.** Where anything
below differs, this is what holds now:

- **A source's last word stands** until its page is read again and says otherwise
  (`claims.ts`). An unchanged, blocked or unparseable page keeps its claims, so
  the gate no longer weighs only what one run happened to observe.
- **A parser fix takes effect by raising the provider's `parserVersion`**: its
  stored page is then read again once. Deleting `ProviderEtag` rows is not needed.
- **Nothing waits for a person.** The review queue is now a read-only decision log
  (`app/admin/DecisionLogTab.tsx`). Admins get at most one message per run
  (`alerts.ts`), announcing each issue when it starts and when it ends.
- **One monthly cleanup** (`cleanup.ts`) replaces `retention.ts`. One cutoff, the
  first day of the previous month (`cutoff.ts`), decides both what is deleted and
  what is let in, in place of the 90-day forward window.
- **Products are merged automatically on exact evidence** (`merge.ts`), and names
  and invented codes are updated from the best source (`naming.ts`).
- **The pipeline looks for gaps in its own coverage** (`coverage.ts`).
- **Followers are told when a date moves** (`lib/notifications/dateMoves.ts`).
- All runs share one lock, and only the latest run can be replayed or retried.

Design doc (options analysis + full architecture, with the measured v1
diagnosis): https://claude.ai/code/artifact/eb5f4531-8d53-4683-946a-6ea917a7329b

## Why

v1 was measured, not guessed. Its last full scan created 3,196 events, marked
3,176 as already-released, and hard-deleted 3,173 — leaving **36 future-dated
events across all seven games**, 55% of live events with no usable date, and 0
of 2,274 live product sets carrying an image. It scraped ~20 community sites for
the full history of every game to surface a few dozen upcoming dates. That churn
was simultaneously the performance problem, the data-quality ceiling and the
site-ban risk.

Root causes: it harvested the past to find the future (no forward-window
filter); every source sat at `COMMUNITY` tier so the confidence model had no
real tier separation to work with; one brittle cheerio table parser served every
source; and there was no politeness budget beyond a concurrency constant.

## Decisions taken (don't relitigate)

- Budget: **< $50/month all-in**, including hosting. Net new spend is currently **$0**.
- **Claude API is deferred**, but the seam is kept — `Reviewer` interface with a
  no-op implementation, `ReviewItem.summary` nullable, `RunDiff` computed and
  stored regardless. Adding it later is one file plus an env var. Note a Claude
  Pro/Max subscription **cannot** fund this — server-side calls need Anthropic
  API credits, a separate billing relationship.
- **No human-in-the-loop as routine.** Correctness is structural: a deterministic
  gate, not editorial review. What the gate finds doubtful is logged, and settles
  itself.
- All v1 scrape logic is considered **dropped**. It stays on disk only until cutover.
- Retention **hard-deletes**, including events with user interactions attached
  (`EventFollow`, `EventReaction`, etc. cascade). Accepted deliberately.
- Region is part of the v2 event key. Region badge shows on cards only when
  region is not `GLOBAL`.

## Architecture

Six stages, one direction. **Fetch is the only stage that touches the network**
and it persists raw payloads *before* anything parses them — which is what makes
every later stage a pure function, and therefore what makes replay work.

```
Fetch      providers/*        → RawPayload[]        (only impure stage)
Normalize  providers/*/parse  → Candidate[]         (zod; rejects, never coerces)
Resolve    identity.ts        → ResolvedCandidate[] (id → code → name → new)
Record     claims.ts          → SourceClaim[]       (immutable ledger)
Gate       gate.ts            → Verdict[]           (pure; the only publish decision)
Apply      apply.ts           → ScanRun.totals + RunDiff
```

Code lives in `lib/ingest/`, DB access in `data/ingest/ingestRepo.ts`.

### The gate — `lib/ingest/gate.ts`

Rules decide visibility; confidence is computed and stored for display and queue
ranking but **does not** decide what publishes. Thresholds live in one exported
`GATE_THRESHOLDS` const.

- **G1** — publish an OFFICIAL date, whatever anyone else says.
- **G2** — else publish the date most **independent** origins agree on, within ±3 days.
- **G3** — a RETAILER date, alone or breaking a tie, publishes once it has held for
  7 calendar days.
- **G4** — SPECULATIVE never publishes a date.
- **G5** — a tie between dates >3 days apart: keep the date already showing.
- **G6** — a move of >14 days applies once it has stood for 3 days.
- **G7** — absence changes nothing: the event keeps its date and status.
  Until 2026-12-30, 14 days of absence marked an upcoming event CANCELLED, which
  cancelled real releases whose official page simply hadn't changed. Site owner's
  rule: cancellation is never inferred, only taken from an official announcement.
- **G8** — a lone prerelease date publishes at once if it matches the game's schedule.

**Independence is by declared origin lineage** (`ORIGINS` in `lib/ingest/types.ts`,
`derivesFrom`). Two origins where one derives from the other — or that share an
ancestor — count as one. This is the rule v1 lacked; four fan sites that all
copied TCGplayer are one source in four hats.

## Providers — `lib/ingest/providers/`

All free, all structured except the two Bandai pages and playriftbound.com.
Fixtures in `tests/fixtures/ingest/`; **tests never hit the network**.

| key | origin | tier | games |
|---|---|---|---|
| `tcgcsv` | tcgplayer | RETAILER | all 7 (categories: MTG 1, YGO 2, PKM 3, OP 68, LOR 71, GDM 86, RIFT 89) |
| `scryfall` | scryfall | COMMUNITY (`derivesFrom: wizards-official`) | MTG |
| `ygoprodeck` | ygoprodeck | COMMUNITY | Yu-Gi-Oh |
| `wikipedia` | wikipedia | COMMUNITY | MTG, PKM, LOR, RIFT |
| `bulbapedia` | bulbapedia | COMMUNITY | Pokémon incl. JP list |
| `bandaiOnePiece` | bandai-official | **OFFICIAL** | One Piece |
| `bandaiGundam` | bandai-official | **OFFICIAL** | Gundam |
| `playriftbound` | riot-official | **OFFICIAL** | Riftbound |
| `bandaiUnionArena` | bandai-official | **OFFICIAL** | Union Arena |

**Per-game origins → publishing rule:** Pokémon/MTG (3 origins, G2), Yu-Gi-Oh /
Lorcana (2, G2), One Piece / Gundam / Riftbound / Union Arena (2-3 incl. a
publisher, **G1**). No game is single-origin.

**Union Arena, added 2026-09-05**, is the pipeline's eighth game and launched
directly on this template rather than migrating off a v1 config: tcgcsv
already carries it (categoryId 81, confirmed to publish the exact same code
format Bandai's own site prints -- "UE24BT", "UE24ST", "UEX07BT", etc.), so it
gets a RETAILER and an OFFICIAL origin from day one. Its product index
(`unionarena-tcg.com/na/products/`) differs from the other two Bandai sites in
one way that matters: the index lists every product's name, category and
release date but never its set code, which only appears on that product's own
detail page. `bandaiUnionArena.ts` is therefore a two-phase fetch like
playriftbound.ts rather than a single-page read like bandaiOnePiece.ts /
bandaiGundam.ts -- read the index, then fetch every upcoming (COMING SOON
section only, not the AVAILABLE NOW archive) booster/deck's detail page for the
one field the index doesn't carry.

Key facts: Scryfall carries `tcgplayer_id` = TCGCSV `groupId` — **372/372
non-digital sets joined exactly**, which is what replaced fuzzy matching as the
primary mechanism. A **cutoff filter** is applied by every
provider at parse time (`cutoff.ts`), the same one the cleanup deletes by — this is
what makes hard deletes safe rather than a churn loop.

Skipped deliberately: **Lorcana** (dates only in per-product marketing prose
across ~28 pages, and its "Everywhere" date disagrees with TCGplayer's shelf date
by a week — would put every Lorcana set in permanent G5 conflict). It already
has two origins and publishes under G2, so a fragile parser would buy nothing.

**Riftbound is no longer skipped, added 2026-09-05.** The original reasoning
("Riot's site is a news landing page; no product index exists") was true of
the page originally evaluated but not of `/en-us/news/announcements/`, which
turned out to publish exactly the one thing neither tcgcsv nor Wikipedia carry
for this game — a **Pre-Rift** date, Riftbound's own term for the week-early
local-store event that precedes a set's worldwide release. Every set
announcement on that page has a consistent `<h2>Set N: Name</h2>` heading
followed by a plain info list (`3-Letter Code`, `Pre-Rift`, `Release`), which
`lib/ingest/providers/playriftbound.ts` parses with a two-phase fetch (read the
announcements index, then every article it links to) since the article URLs
aren't known ahead of time the way a static page spec is. This also gives
Riftbound its first OFFICIAL-tier origin, so a date it states now publishes
under G1 rather than needing tcgcsv/Wikipedia agreement.

A fan site, riftbound.gg, has the same information in cleaner HTML tables and
was evaluated first — but its `robots.txt` explicitly disallows
`anthropic-ai`/`Claude-Web`/`GPTBot`/`CCbot` by name (a Raptive ad-network
requirement). Deliberately not worked around by presenting as a different
user-agent: that is the site's stated policy, not an artifact of detection.
playriftbound.com's `robots.txt` is wide open (`Allow: /`, no bot-specific
rules), which is the other reason it was preferred once both were found to
carry the same data.

## Status

| Phase | Commit | Landed |
|---|---|---|
| 1 | `6038310` | Schema substrate, six-stage skeleton, gate, replay/retry |
| 2 | `092af77` | Five structured providers, fixtures, polite fetch layer |
| 3 | `f5c3142` | Set-code identity tier (see below) |
| 3 | `0ae1039` | Bandai publisher providers — first OFFICIAL-tier origins |
| 4 | `6fa0d36` | Region in event key, region badge, placeholder-name fix, retention alignment |
| 5 | (pending) | Cron trigger route, provider health/replay/retry UI, freshness alarms, review queue UI |
| 6 | (pending) | Cutover: v1 deleted, shared dependencies extracted into lib/ingest, subscriber notifications ported, admin surface updated |

**670 tests passing** (net down from 742: the v1 test surface deleted --
crawler orchestrate/dedup/dedupPass/lifecycle/retention/mergeUndo/
mergeEventPersonalization/htmlTableAdapter/scheduler -- was larger than the
handful of tests the extracted modules (nameMatching, dateParsing,
confidence, notifications) needed on their new path), typecheck, lint, and a
production build all clean.
Nothing pushed. One **pre-existing** lint error in
`app/calendar/MobileMonthCalendar.tsx` (`react-hooks/set-state-in-effect`) is
unrelated to this work.

### Two bugs this work uncovered, both real

1. **Phase 2's resolver was silently false-merging.** Seven Marvel Super Heroes
   products fused into one ProductSet at 0.86 similarity; also Star Trek +
   Star Trek Commander, Secret Lair Drop Series + Secret Lair Series, and three
   more. The Phase 3 identity fix made set counts go *up*, which is the tell.
2. **Retention was 30 days against a 90-day forward window.** Anything 30–90 days
   past its date was purged nightly and re-ingested the next run — v1's churn
   loop, rebuilt. Fixed by flooring the event purge at `FORWARD_WINDOW_DAYS`.

### Identity resolution — `lib/ingest/identity.ts`

Order: **external id → set code → name → new**, returned in `matchedBy`.
The code tier exists because TCGCSV prefixes codes (`ME06: Delta Reign`) while
wikis use expansion-series names (`Mega Evolution—Delta Reign`) — these scored
0.571 and did not match, so Pokémon would have published nothing.

Three guards keep the looser matching safe: **code disagreement vetoes a name
match**; a code one origin gives to several products is not a key (TCGCSV's
Pokémon `abbreviation` is `POP` for all nine POP Series sets); tail comparison
is exact-only. Placeholder codes and names (`TBA`, `TBD`, `Unnamed …`) are never
identity keys — the prefix rule stops at a word boundary because Unglued /
Unhinged / Unstable / Unfinity are real products.

## Phase 5 — done, not yet pushed

1. **Authenticated cron trigger route** — `POST /api/ingest/run`
   (`app/api/ingest/run/route.ts`). Bearer token from `INGEST_TRIGGER_TOKEN`
   compared with `timingSafeEqual`, **fails closed if the env var is unset**,
   also accepts an admin session (so the System tab can call it without
   handing the browser the shared secret). Returns 202 immediately; the run
   itself is fire-and-forget, logged on completion. Reuses `startIngest`'s
   existing `JobLock`, so it can't race a concurrent scan (v1's scheduler
   included — they still share one lock). v1's in-process scheduler is
   untouched and still the live trigger until cutover.
2. **Provider health + replay controls**, `app/admin/SystemTab.tsx` +
   `data/admin/adminRepo.ts`. Per-run per-provider status (OK/PARTIAL/FAILED,
   the PARTIAL case computed because `ScanRun.status` alone can't express
   "4 of 5 providers worked"), a per-provider freshness table, and Replay
   (no network, re-derives from stored payloads) / Retry-failed (re-fetches
   only FAILED providers) buttons wired to `lib/ingest/replay.ts`.
3. **Freshness alarms** — `lib/ingest/freshness.ts` + new `ProviderAlarm`
   table. Pure `evaluateFreshness` (testable at the hour, no clock/DB) plus
   `runProviderFreshnessAlarmPass`, idempotent by design: the *condition*
   (≥48h silent) is true every run for the length of an outage, but the
   `ProviderAlarm` row remembers whether anyone's been told, so a standing
   outage alarms once and then at most once per 24h repeat window, and a
   recovery sends its own distinct notice. Dispatches through a new
   `dispatchAdminAlarm` (`lib/notifications/dispatch.ts`) to every active
   admin's already-configured email/Discord channels — no new channel, no new
   opt-in.
4. **Review queue UI** — `app/admin/ReviewQueue.tsx`, wired into
   `ReviewTab.tsx` alongside (not merged with) v1's existing contradiction
   list, since the two pipelines' flags mean different things while both are
   live. Renders the raw claim comparison when `summary` is null (always,
   today) rather than fabricating one. "Accept" writes the claim's date onto
   the event and sets `isManualOverride` — `applyVerdictToEvent`
   (`data/ingest/ingestRepo.ts`) already skips the date write for an
   overridden event on every later scan, so this one flag is enough to make
   the decision stick. "Keep"/"Dismiss" just close the item.

Test coverage added alongside: `evaluateFreshness`'s 48h boundary and
never-succeeded case, `runProviderFreshnessAlarmPass`'s idempotency/repeat/
recovery behavior against a real DB, `dispatchAdminAlarm`'s per-channel/
per-recipient isolation, the trigger route's auth matrix (bearer token,
admin session, fail-closed-when-unset, malformed body, already-running), and
the review-resolution paths (accept/keep/dismiss, already-resolved,
out-of-range claim index) plus the System tab's health classification.

## Cutover (Phase 6) — done 2026-09-07

1. ~~**Golden set**: hand-verify every upcoming release across the seven games
   against publisher announcements, commit as a fixture the gate is tested
   against forever.~~ **STRUCK 2026-09-07 as unachievable** -- the hand
   verification this depends on isn't work this project can source, so the
   fixture can't exist. Not deferred; don't raise it again. See the
   2026-09-07 update at the top of this file.
2. ~~**Shadow run**: v2 nightly to a shadow table for two weeks, diffed daily
   against the golden set.~~ **STRUCK** -- it was only ever a way to exercise
   item 1's fixture, so it goes with it.
3. **Done.** Deleted `lib/crawler/`, `data/crawler/crawlerRepo.ts`,
   `tests/crawler*.test.ts`, the dead source configs in `prisma/seed.ts`, and
   the in-process scheduler -- see the 2026-09-07 update above for what had
   to be extracted first so v2 kept working.
4. **Done, commit `f9b7cfb`.** `ProductSet.code` is now `NOT NULL` with a
   `codeIsSynthetic` companion flag (`prisma/schema.prisma`). The migration
   (`prisma/migrations/20260905065243_require_product_set_code`) deleted
   every existing `ProductSet` row (cascading to `ReleaseEvent` and
   everything hanging off it -- claims, review items, and **all
   user-generated data**: follows, personal notes, dismissals, reactions,
   comments) rather than backfilling a code for rows already live, per the
   site owner's explicit instruction to wipe production rather than
   reconcile it. Applied to production via the normal auto-deploy
   (`prisma migrate deploy` on push to `main`) once this commit reached
   `main`. `lib/ingest/orchestrate.ts`'s `synthesizeProductSetCode` invents a
   code for any future candidate from a code-less origin (a wiki) so
   new-product creation never blocks on a code nobody's published yet;
   `codeIsSynthetic` keeps that invention out of `identity.ts`'s code-tier
   matching (`buildCodeIndex` skips it) so it can never masquerade as a fact
   a source printed. Covered by `tests/ingestIdentity.test.ts`
   (matching-side exclusion) and `tests/ingestSyntheticCode.test.ts`
   (creation + idempotency on replay).

## Known risks / deferred

- **Bandai JP sites deferred.** Label is 発売日, dates read `2026.10.03(土)`,
  codes are full-width `【EB-05】`, and `TITLE_CODE` is the accessory filter —
  getting it wrong puts playmats on the calendar at OFFICIAL tier. Notes in
  `lib/ingest/providers/bandaiOnePiece.ts`.
- **Bandai pagination is by announcement, not release date.** Three pages covered
  the 90-day window with one page of margin; an announcement burst could push a
  near-future product to page 4. Widening it is one constant.
- **The code veto assumes origins agree on codes.** True across all seven
  providers today. A future origin with its own code vocabulary would split
  legitimate pairs rather than merge them — conservative, but it would show as a
  silent drop in the pairing rate. The per-game counts pinned in
  `tests/ingestIdentityFixtures.test.ts` are the tripwire.
- **TCGCSV is a courtesy mirror of TCGplayer's catalogue** with no uptime
  promise, and it's the widest provider. Every game keeps a second origin so its
  loss degrades coverage rather than emptying the calendar. Read its terms before
  launch; put a real contact address on the crawler's user-agent.
- Two JP rows collapsing onto one English product would be a within-JP G5
  conflict. Doesn't occur in the fixtures; the gate handles it as designed.

## Conventions

Providers are pluggable: implement `Provider` in `lib/ingest/providers/types.ts`
and register in `registry.ts`. Stages 2–6 stay **pure** — no I/O, no
`Date.now()` (inject `now`) — or replay breaks. Keep DB access in the repo
module. Log via `lib/logger.ts`'s `logEvent`. Comment *why*, matching the
surrounding code.

`ENVIRONMENT.md` is gitignored and machine-local. **The repo is public — never
commit hostnames, IPs, or secrets.**
