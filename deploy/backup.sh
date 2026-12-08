#!/usr/bin/env bash
# Daily backup of the database (safe while the app runs). Crontab:  0 3 * * * /path/to/wa-portal/deploy/backup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
OUT="backups/portal-$(date +%F).db"
rm -f "$OUT"
node --disable-warning=ExperimentalWarning -e "new (require('node:sqlite').DatabaseSync)('data/portal.db').exec(\"VACUUM INTO '$OUT'\")"
find backups -name 'portal-*.db' -mtime +14 -delete
echo "Backup written to $OUT"
