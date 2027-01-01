# Backups

The Supabase free plan takes no backups, so the `backup` edge function does it.

| Copy | Where | Kept |
|---|---|---|
| Nightly, 02:50 UTC | Supabase, private `backups` bucket, `nightly/` | 30 nights |
| First of each month, without the guest register | same bucket, `monthly/` | a year |
| Google Drive, each morning | "Cringley Cottage backups" folder in the owner's Drive | 14 nights (plus 30 days in Drive's bin), monthly ones a year |
| On demand | Admin page, Backups: a fresh copy, or any stored one | up to whoever downloads it |

The guest register is left out of the long-kept copies because it has to be deleted 12 months after a stay.

**What's in a file:** every table in the `public` schema, including ones added later, as gzipped JSON. Left out: two-factor backup codes, rate-limit counters, the backup log and account passwords. Edge function secrets and the code aren't in it either; the code is in this repository.

**If something stops:** a failed backup emails Mark. So does three days without a Drive copy. The Drive script fails, and Google emails its owner, if there has been no new backup for two days. Admin, Backups shows the last time each one worked.

## Google Drive copy

Admin, Backups, "Copy the Google Drive script" gives `restore/drive-copy.gs` with the key filled in. Paste it into a new project at script.google.com, choose `setup`, press Run and allow access.

The key can read every backup. To replace it, run this in the SQL editor, then set the script up again:

```sql
select vault.update_secret((select id from vault.secrets where name = 'backup_copy_key'),
  encode(extensions.gen_random_bytes(32), 'hex'));
```

`admin.html` holds its own copy of the script; change both together.

## Restoring

1. Take a fresh copy from the admin page first, if it still opens.
2. `node supabase/restore/make-restore-sql.mjs <backup file> > restore.sql`
3. Run `restore.sql` in the Supabase SQL editor.

It puts back rows that are missing and never changes or deletes existing ones. To undo a bad edit to a row that still exists, look up the old values in the file and correct it by hand.

Before restoring an older file, check for guests who have since asked to be deleted, and for guest register entries past 12 months (the daily job removes those again at 03:15 UTC).

**On a brand new project:** run `schema/2026-10-24-snapshot.sql`, then `deals-and-marketing-database-change.sql` and the later migrations, and create the owner accounts, before step 2. Then deploy the edge functions, set their secrets and change the project address in the site.
