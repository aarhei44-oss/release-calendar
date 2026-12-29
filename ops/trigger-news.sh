#!/bin/sh
# News-feed fetch trigger, run via cron on the droplet (not part of the
# CI/CD deploy pipeline -- this and its cron entry live only on the host,
# same as trigger-ingest.sh). Calls the app's own POST /api/news/run
# (app/api/news/run/route.ts) rather than running any fetch logic itself.
set -e

ENV_FILE="/root/release-calendar/.env"
TOKEN=$(grep '^NEWS_TRIGGER_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')

if [ -z "$TOKEN" ]; then
  echo "[trigger-news] $(date -u +%FT%TZ) NEWS_TRIGGER_TOKEN not set in $ENV_FILE, aborting" >&2
  exit 1
fi

# Fire-and-forget on the server side (202 Accepted); this just confirms the
# trigger itself was accepted, not that every source fetched cleanly -- see
# the admin System tab's "News sources" block for that.
#
# 409 (a pass is still running) and 429 (within 15 min of the last pass
# finishing) are refusals from the route's run guard and deliberately exit 1
# so cron mails: on a 6h schedule either one means something is wrong (a
# wedged run, or something else triggering news).
#
# 127.0.0.1, not localhost: the app container publishes on IPv4 loopback only,
# and localhost resolves to ::1 first on the droplet. curl falls back, but
# naming the address the app actually listens on keeps this deterministic --
# same reasoning as nginx's proxy_pass.
HTTP_CODE=$(curl -s -o /tmp/trigger-news-response.json -w '%{http_code}' \
  -X POST http://127.0.0.1:3000/api/news/run \
  -H "Authorization: Bearer $TOKEN")

echo "[trigger-news] $(date -u +%FT%TZ) HTTP $HTTP_CODE $(cat /tmp/trigger-news-response.json)"

case "$HTTP_CODE" in
  2??) exit 0 ;;
  *) exit 1 ;;
esac
