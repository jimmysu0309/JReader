**English** | [繁體中文](backup.md)

# Backup and restore

JReader keeps its data in two places: D1 (article records, tags, highlights, notes, progress, accounts) and R2 (article HTML, images, uploaded files). `tools/backup` copies both to your own computer and can restore them into another JReader.

Run every command from the project root. The tool reads its connection settings from the environment or from `.env` in the root:

```
JREADER_URL=https://<your JReader address>
JREADER_TOKEN=<an administrator's API token>
```

The `.env.production` created during setup already has both lines; copy it to `.env` (both files are in `.gitignore`). The backup endpoints accept administrator tokens only.

## Layers of protection

| Layer | Where | Protects against | Does not protect against |
|---|---|---|---|
| D1 Time Travel | Cloudflare, automatic | The database being damaged or rows deleted within 30 days | Files in R2; anything older than 30 days; losing the Cloudflare account |
| Local incremental backup | `~/JReader-backups` | Database and every R2 file; damaged files (old versions are kept) | This computer failing |
| Second copy (optional) | Another disk you choose | This computer failing | That disk failing too |
| Zip download | Manual, from the admin pages | An offline copy for reading (one account) | Cannot be restored into JReader |

The search index and semantic-search vectors are not backed up; they are rebuilt from the articles after a restore.

## Backing up

```bash
node tools/backup/index.mjs backup     # one backup (incremental: unchanged files are not fetched again)
node tools/backup/index.mjs list       # list backups
```

The first run downloads everything; later runs fetch only what changed. The backup folder:

```
~/JReader-backups/
  blobs/              every R2 file, latest version only
  snapshots/<time>/   one table snapshot per backup, plus manifest.json (written last; missing = that backup did not finish)
  versions/<time>/    files that backup overwrote, used when restoring an older backup
  logs/               logs of scheduled runs
```

Snapshots from the last 30 days are all kept; older ones are thinned to the last one of each week.

Optional environment variables:

| Variable | Purpose |
|---|---|
| `JREADER_BACKUP_DIR` | Where backups go (default `~/JReader-backups`) |
| `JREADER_BACKUP_MIRROR` | Location of a second copy, for example `/Volumes/<disk>/JReader-backups` on an external drive or NAS. Synced after each successful backup; skipped when the disk is not mounted and caught up next time |

Do not point `JREADER_BACKUP_DIR` at a network drive: each backup reads and writes tens of thousands of small files and becomes very slow. Keep the backup local and use `JREADER_BACKUP_MIRROR` for the second copy.

### Daily automatic backup (macOS)

```bash
tools/backup/scheduled.sh install      # install the schedule: one backup every day at 03:00
tools/backup/scheduled.sh status       # last success, whether the schedule is loaded
tools/backup/scheduled.sh run          # run once now
tools/backup/scheduled.sh uninstall
```

The schedule runs the copy that `install` places in `~/Library/Application Support/JReader-backup/` (including `.env`). **Rerun `install` after changing `tools/backup/`, the token, or the backup location.** A failure, or three days without a success, raises a macOS notification.

On other systems, use your own scheduler (cron, a systemd timer, Task Scheduler) to run `node tools/backup/index.mjs backup` once a day.

Each run also reports its result to the server; see the Backup page of the admin pages (`/admin/backups`).

## Restoring

A restore only writes into an **empty** JReader, so it cannot overwrite existing data. Deploy a new one following [`SETUP.md`](SETUP.md) (up to the migrations and the token), then:

```bash
node tools/backup/index.mjs list
node tools/backup/index.mjs restore <backup name> --to https://<new JReader address>
```

- If the target's token differs from the source's, set `JREADER_RESTORE_TOKEN`
- If it is interrupted, add `--resume` to the same command to continue
- If the data is restored and only the search index is missing: `node tools/backup/index.mjs reindex <backup name> --to <address>`
- When restoring an older backup, the tool uses that backup's records to pick each file's version at the time from `versions/`
- With semantic search configured, run `node tools/embed-all.mjs` afterwards to recompute vectors (billed by Workers AI)

To check that a backup really works, restore it locally: `npm run db:migrate:local`, `npm run dev`, then `restore <backup name> --to http://127.0.0.1:8787`.

### Rescuing one article

When an article's content is damaged, first try "Revert to previous version" or "Revert to original" in the article info panel (the server keeps both for every article). Failing that, take the file from `~/JReader-backups/blobs/html/<article id>.html` (or an older copy under `versions/<time>/`) and put it back through the backup endpoint:

```bash
set -a; . ./.env; set +a
curl -X PUT -H "Authorization: Token $JREADER_TOKEN" --data-binary @<that file> \
  "$JREADER_URL/api/v1/backup/blob?key=html/<article id>.html"
```

### A damaged database (within 30 days)

Cloudflare's D1 Time Travel rewinds the database to a point in time, without touching the local backup:

```bash
npx wrangler d1 time-travel info jreader -c wrangler.production.jsonc
npx wrangler d1 time-travel restore jreader --timestamp=<time> -c wrangler.production.jsonc
```

This rewinds the whole database: records of articles saved after that time disappear (their files remain in R2). Run a `backup` first.

## What a backup does not contain

To rebuild the whole server you need these in addition to the code and a backup:

- `wrangler.production.jsonc` (your resource IDs and domains) and `.env.production` (the token): keep your own copy
- Worker secrets: `API_TOKEN_HASH` can be recomputed from the token; if `GEMINI_KEY_SECRET` is lost, each account re-enters its AI key
- Cloudflare Access applications and policies: set up again following step 7 of SETUP
- OAuth grants for MCP (stored in KV): reconnect each AI tool once
