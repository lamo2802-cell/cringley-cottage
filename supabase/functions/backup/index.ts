import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Nightly backup of the booking data, and the ways to get a copy of it.
// How it fits together and how to restore: supabase/BACKUPS.md.
//
// POST { action }, from one of three callers:
//   the schedule (x-sync-secret)        nightly
//   an owner who has passed 2FA         list, get, fresh, drive-key
//   the Google Drive script
//     (x-backup-copy-key)               list, get, copied
//
// Files in the private "backups" bucket:
//   nightly/YYYY-MM-DD.json.gz   everything, kept 30 nights
//   monthly/YYYY-MM-01.json.gz   without the guest register, kept a year

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SYNC_SECRET = Deno.env.get("SYNC_SECRET");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
const FROM_EMAIL = "Cringley Cottage <hello@cringleycottage.com>";
const ALERT_EMAIL = "lamo2802@gmail.com";

const BUCKET = "backups";
const KEEP_NIGHTS = 30;
const KEEP_MONTHLY_DAYS = 366;
const FILE_PATH = /^(nightly|monthly)\/\d{4}-\d\d-\d\d\.json\.gz$/;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function file(blob: Blob): Response {
  return new Response(blob, { headers: { ...CORS_HEADERS, "Content-Type": "application/gzip", "Cache-Control": "no-store" } });
}

const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const store = db.storage.from(BUCKET);

// True when the session has passed the authenticator-code step (aal2), not
// just the password. Only read after getUser() has accepted the token.
function passedTwoFactor(token: string): boolean {
  try {
    return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).aal === "aal2";
  } catch {
    return false;
  }
}

async function callerIs(req: Request): Promise<"schedule" | "owner" | "drive" | null> {
  const syncSecret = req.headers.get("x-sync-secret");
  if (syncSecret !== null) return SYNC_SECRET && syncSecret === SYNC_SECRET ? "schedule" : null;

  const copyKey = req.headers.get("x-backup-copy-key");
  if (copyKey !== null) {
    const { data: wanted } = await db.rpc("backup_copy_key");
    return wanted && copyKey === wanted ? "drive" : null;
  }

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const callerClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: `Bearer ${token}` } } });
  const { data, error } = await callerClient.auth.getUser(token);
  if (error || data?.user?.app_metadata?.role !== "owner" || !passedTwoFactor(token)) return null;
  return "owner";
}

async function snapshot(withRegister: boolean): Promise<Blob> {
  const { data, error } = await db.rpc("backup_snapshot", { p_with_register: withRegister });
  if (error) throw new Error(`Reading the database: ${error.message}`);
  // An empty or odd answer must never be stored as if it were a good backup.
  const counts = JSON.parse(data as string).counts;
  if (!counts?.bookings || !counts?.site_settings) throw new Error("The backup came back without any bookings or settings");
  return await new Response(new Blob([data as string]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
}

async function listFiles() {
  const files: { path: string; size: number }[] = [];
  for (const folder of ["nightly", "monthly"]) {
    const { data, error } = await store.list(folder, { limit: 1000, sortBy: { column: "name", order: "desc" } });
    if (error) throw new Error(`Listing the backups: ${error.message}`);
    for (const f of data || []) {
      const path = `${folder}/${f.name}`;
      if (FILE_PATH.test(path)) files.push({ path, size: Number(f.metadata?.size) || 0 });
    }
  }
  return files;
}

async function save(path: string, blob: Blob) {
  const { error } = await store.upload(path, blob, { contentType: "application/gzip", upsert: true });
  if (error) throw new Error(`Saving ${path}: ${error.message}`);
}

async function alertOwner(subject: string, text: string) {
  let error: string | null = null;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to: ALERT_EMAIL, subject, text }),
    });
    if (!res.ok) error = `Resend ${res.status}: ${(await res.text()).slice(0, 500)}`;
  } catch (e) {
    error = String(e);
  }
  await db.from("email_log").insert({ function_name: "backup", recipient: ALERT_EMAIL, subject, ok: !error, error });
}

async function nightly() {
  const now = new Date();
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);
  const today = daysAgo(0);
  const path = `nightly/${today}.json.gz`;

  const blob = await snapshot(true);
  await save(path, blob);

  // The long-kept copy. Made on the first run of each month, so a missed
  // night on the 1st doesn't leave the month without one.
  const monthly = `monthly/${today.slice(0, 7)}-01.json.gz`;
  let files = await listFiles();
  if (!files.some(f => f.path === monthly)) {
    await save(monthly, await snapshot(false));
    files = await listFiles();
  }

  // Old files go only once the new one is safely stored.
  const old = files.map(f => f.path).filter(p => {
    const date = p.slice(8, 18);
    return date < daysAgo(p.startsWith("nightly/") ? KEEP_NIGHTS : KEEP_MONTHLY_DAYS);
  });
  if (old.length) {
    const { error } = await store.remove(old);
    if (error) throw new Error(`Removing old backups: ${error.message}`);
  }
  await db.from("backup_runs").insert({ kind: "nightly", ok: true, file_name: path, size_bytes: blob.size });

  // One email if the Drive copies were working and then stopped. The window
  // is a day wide and this runs daily, so it's sent once.
  const { data: lastCopy } = await db.from("backup_runs").select("created_at")
    .eq("kind", "drive").eq("ok", true).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (lastCopy) {
    const days = (now.getTime() - new Date(lastCopy.created_at).getTime()) / 86400000;
    if (days >= 3 && days < 4) {
      await alertOwner("Cringley Cottage backups have stopped copying to Google Drive",
        "The nightly backup is still being saved in Supabase, but nothing has been copied to your Google Drive for 3 days.\n\nOpen script.google.com, choose the Cringley Cottage backup script and run \"setup\" again.");
    }
  }
  return { ok: true, path, size: blob.size, removed: old.length };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  let caller: Awaited<ReturnType<typeof callerIs>> = null;
  try {
    caller = await callerIs(req);
    if (!caller) return json({ ok: false, error: "Owner only" }, 403);
    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (caller === "schedule") {
      if (action !== "nightly") return json({ ok: false, error: "Unknown action" }, 400);
      return json(await nightly());
    }

    if (action === "list") return json({ ok: true, files: await listFiles() });
    if (action === "get") {
      if (typeof body.path !== "string" || !FILE_PATH.test(body.path)) return json({ ok: false, error: "Unknown backup" }, 400);
      const { data, error } = await store.download(body.path);
      if (error || !data) return json({ ok: false, error: "That backup couldn't be found" }, 404);
      return file(data);
    }
    if (caller === "drive" && action === "copied") {
      const { error } = await db.from("backup_runs").insert({ kind: "drive", ok: true });
      if (error) throw new Error(error.message);
      return json({ ok: true });
    }
    if (caller === "owner" && action === "fresh") return file(await snapshot(true));
    if (caller === "owner" && action === "drive-key") {
      const { data, error } = await db.rpc("backup_copy_key");
      if (error || !data) throw new Error(error?.message || "No copy key set");
      return json({ ok: true, key: data });
    }
    return json({ ok: false, error: "Unknown action" }, 400);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("backup:", message);
    if (caller === "schedule") {
      await db.from("backup_runs").insert({ kind: "nightly", ok: false, error: message.slice(0, 500) });
      await alertOwner("Cringley Cottage: last night's backup failed",
        `The nightly backup of the booking data didn't finish. Earlier backups are still there.\n\nWhat went wrong: ${message}`);
    }
    return json({ ok: false, error: "The backup didn't work. Please try again." }, 500);
  }
});
