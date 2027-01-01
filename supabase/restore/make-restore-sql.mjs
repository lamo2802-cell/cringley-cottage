// Turns a backup file into SQL that puts the data back.
//   node make-restore-sql.mjs nightly-2027-01-02.json.gz > restore.sql
// It only adds rows that are missing and never changes or deletes one that is
// there. See ../BACKUPS.md before using it.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const raw = readFileSync(process.argv[2]);
const text = (raw[0] === 0x1f ? gunzipSync(raw) : raw).toString('utf8');
const backup = JSON.parse(text);
if (backup.format !== 1) throw new Error('Not a Cringley Cottage backup file');

// Tables that others point at go first.
const first = ['bookings', 'reviews'];
const names = [...first, ...Object.keys(backup.tables).filter(t => !first.includes(t)).sort()];
const ident = s => '"' + s.replaceAll('"', '""') + '"';
const literal = v => "'" + JSON.stringify(v).replaceAll("'", "''") + "'";
// Links to login accounts, which don't exist on a brand new project.
const accountLinks = { fire_checks: 'inspected_by_user_id', marketing_sends: 'sent_by' };

const out = [`-- Cringley Cottage restore, from the backup taken ${backup.taken_at}`, 'begin;', 'set local standard_conforming_strings = on;'];
for (const t of names) {
  const rows = backup.tables[t] || [];
  if (!rows.length) continue;
  const cols = Object.keys(rows[0]);
  const values = cols.map(c => accountLinks[t] === c
    ? `(select u.id from auth.users u where u.id = r.${ident(c)})` : `r.${ident(c)}`);
  out.push(`insert into public.${ident(t)} (${cols.map(ident).join(', ')}) overriding system value`,
    `select ${values.join(', ')} from jsonb_populate_recordset(null::public.${ident(t)}, ${literal(rows)}::jsonb) r`,
    'on conflict do nothing;');
}
out.push(
  `select setval('public.booking_ref_seq', greatest(${Number(backup.booking_ref_seq)}, (select last_value from public.booking_ref_seq)));`,
  `select setval(pg_get_serial_sequence('public.email_log', 'id'), greatest(1, (select max(id) from public.email_log)));`,
  'commit;');
console.log(out.join('\n'));
