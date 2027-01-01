// Cringley Cottage: keeps a private copy of the nightly backups in Google Drive.
//
// Set up once: paste this into a new project at script.google.com, choose
// "setup" in the toolbar, press Run and allow access. It then runs every
// morning by itself. Get this script from the Backups section of the admin
// page, which fills in the key. Keep it private: the key opens the backups.

const BACKUP_URL = 'https://yfeyswuxhgezkpcjhznp.supabase.co/functions/v1/backup';
const COPY_KEY = '__COPY_KEY__';
const FOLDER_NAME = 'Cringley Cottage backups';
// Drive keeps deleted files in the bin for another 30 days, so nightly copies
// are gone for good after about 6 weeks.
const KEEP_NIGHTLY_DAYS = 14;
const KEEP_MONTHLY_DAYS = 366;

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'copyBackups')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('copyBackups').timeBased().everyDays(1).atHour(5).create();
  copyBackups();
}

function copyBackups() {
  const files = JSON.parse(callBackup({ action: 'list' }).getContentText()).files;
  const newest = files.map(f => f.path).filter(p => p.startsWith('nightly/')).sort().pop();
  // Google emails you when a script fails, so this doubles as an alarm.
  if (!newest || dateOf(newest) < daysAgo(2)) throw new Error('No new Cringley Cottage backup for two days. Newest: ' + newest);

  const folder = backupFolder();
  const have = {};
  for (const it = folder.getFiles(); it.hasNext();) { const f = it.next(); have[f.getName()] = f; }

  files.forEach(f => {
    const name = f.path.replace('/', '-');
    if (have[name] || tooOld(name)) return;
    folder.createFile(callBackup({ action: 'get', path: f.path }).getBlob().setName(name));
  });
  Object.keys(have).filter(tooOld).forEach(name => have[name].setTrashed(true));
  callBackup({ action: 'copied' });
  console.log('Done. The backups are in ' + folder.getUrl());
}

function callBackup(body) {
  return UrlFetchApp.fetch(BACKUP_URL, {
    method: 'post', contentType: 'application/json',
    headers: { 'x-backup-copy-key': COPY_KEY }, payload: JSON.stringify(body),
  });
}

function backupFolder() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('folderId');
  if (id) {
    try {
      const folder = DriveApp.getFolderById(id);
      if (!folder.isTrashed()) return folder;
    } catch (e) { /* deleted: make a new one */ }
  }
  const folder = DriveApp.createFolder(FOLDER_NAME);
  props.setProperty('folderId', folder.getId());
  return folder;
}

// Only ever true for names this script gives its own copies.
function tooOld(name) {
  const m = /^(nightly|monthly)-(\d{4}-\d\d-\d\d)\.json\.gz$/.exec(name);
  return !!m && m[2] < daysAgo(m[1] === 'nightly' ? KEEP_NIGHTLY_DAYS : KEEP_MONTHLY_DAYS);
}
function dateOf(path) { return path.slice(8, 18); }
function daysAgo(n) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }
