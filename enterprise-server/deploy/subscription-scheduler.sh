#!/bin/sh
# Run from an authenticated gcloud session. Default is a read-only plan.
set -eu
vpn_project=${PROJECT_ID:-articulate-sol-302205}
vpn_region=${REGION:-asia-east1}
vpn_origin=${PUBLIC_BASE_URL:-https://vpn-243359801139.asia-east1.run.app}
vpn_job=${JOB_NAME:-vpn-subscription-refresh}
if [ "${1:-}" != --apply ]; then
  printf '%s\n' "Plan: $vpn_project / $vpn_region / $vpn_job" \
    "POST $vpn_origin/api/jobs/refresh every 5 minutes; server respects workspace refresh interval." \
    'Authentication: existing vpn-job-token secret; no new database or compute service.' \
    'This does not enable automatic pool delivery. Enable that separately in workspace settings.' \
    'Pass --apply only after production configuration approval.'
  exit 0
fi
vpn_temp=$(mktemp -d)
trap 'rm -rf "$vpn_temp"' EXIT HUP INT TERM
chmod 700 "$vpn_temp"
gcloud secrets versions access latest --project "$vpn_project" --secret vpn-job-token --out-file "$vpn_temp/token"
python3 - "$vpn_temp" "$vpn_origin" <<'PY'
import json, pathlib, sys, os
root=pathlib.Path(sys.argv[1]); token=(root/'token').read_text().strip()
assert token and '\n' not in token
data={'uri':sys.argv[2].rstrip('/')+'/api/jobs/refresh','http-method':'POST','schedule':'*/5 * * * *','time-zone':'Asia/Shanghai','attempt-deadline':'300s','message-body':'{}','headers':{'Authorization':'Bearer '+token,'Content-Type':'application/json'},'max-retry-attempts':2,'min-backoff':'30s','max-backoff':'300s'}
fd=os.open(root/'flags.json',os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
with os.fdopen(fd,'w') as f: json.dump(data,f)
PY
if gcloud scheduler jobs describe "$vpn_job" --project "$vpn_project" --location "$vpn_region" --format='value(name)' >/dev/null 2>&1; then
  gcloud scheduler jobs update http "$vpn_job" --project "$vpn_project" --location "$vpn_region" --flags-file "$vpn_temp/flags.json" --quiet --format='value(name)'
else
  gcloud scheduler jobs create http "$vpn_job" --project "$vpn_project" --location "$vpn_region" --flags-file "$vpn_temp/flags.json" --quiet --format='value(name)'
fi
