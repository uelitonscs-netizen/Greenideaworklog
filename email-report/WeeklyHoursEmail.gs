//
// WorkLog · Weekly hours e-mail (Google Apps Script)
//
// Every Friday from 5 PM (New York time), as soon as every helper has clocked out (Ueliton and Rafael are not
// waited for; checked every 15 minutes, sent anyway at 11 PM with who is still clocked in), this script reads the week's hours from the WorkLog
// Firebase and e-mails a report to the Green Idea address: hours per helper, per day,
// overtime, paid holidays, pay, what was already paid this week and what is left.
//
// Same rules as the WorkLog app: week Monday–Sunday, overtime after the Settings threshold
// (default 40 h) at the Settings multiplier (default 1.5×), paid holiday hours never count
// toward overtime, salaried people ($0/hr) are listed with hours only.
//
// It only READS from Firebase (the single write is the "last backup" date in wl_config/backupInfo).
// It never changes hours, payments or anything else.
//
// Also: every Sunday around 2 AM it saves a full backup of the WorkLog data (same file as
// Settings → Data backup → Download) in the Google Drive folder "WorkLog backups", keeping the
// last 12. The app's "Restore from a backup file" reads these files.
//
// Also: on the 1st of each month around 8 AM it e-mails last month's summary (payroll per helper,
// overtime, holidays, payments, hours per job, finished jobs with profit and margin, by client).
//
// Permissions are kept small (file appsscript.json): send e-mail only (MailApp, not Gmail),
// Drive only for files this script creates (the backups), internet requests, and its own triggers.
//
// Setup (once): see the steps in the WorkLog chat. In short:
// 1. Paste this file in a new project at script.google.com (signed in as the Green Idea Google account).
// 2. Project Settings → Script Properties → add WL_PASSWORD (the WorkLog admin password).
// 3. Run "setup" once and allow the permissions.
//

var WL = {
  apiKey: 'AIzaSyBHQWTKirZQZ_ua9chnaLy7lnXi0KDygPA',   // public web key of the WorkLog app (same as in index.html)
  projectId: 'work-log-5aa9f',
  adminEmail: 'greenideainsulation@gmail.com',          // WorkLog admin login
  sendTo: 'greenideainsulation@gmail.com',              // who receives the report (comma-separated for more)
  tz: 'America/New_York',
  backupFolder: 'WorkLog backups',
  backupKeep: 12,
  backupCollections: ['helpers', 'entries', 'payments', 'advances', 'absences', 'projects', 'projectExpenses', 'projectPhotos',
    'projectHistory', 'wl_config', 'fieldbid', 'helperReports', 'managers', 'hoursLog', 'woPhotos'],
  appUrl: 'https://uelitonscs-netizen.github.io/Greenideaworklog/',
  weeklyFrom: 17,          // Friday, from 5 PM
  weeklyLast: 23,          // at 11 PM it is sent even if someone is still clocked in
  noWait: ['ueliton', 'rafael']   // first names not waited for (salaried people are not waited for either)
};

// Run once: creates the triggers — a check every 15 minutes for the Friday e-mail (it only acts on Friday from 5 PM),
// the Sunday backup (about 2 AM) and the monthly summary (1st, about 8 AM) — then saves a backup in Drive right away.
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var f = t.getHandlerFunction();
    if (f === 'sendWeeklyReport' || f === 'fridayCheck' || f === 'backupToDrive' || f === 'sendMonthlySummary') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('fridayCheck').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('backupToDrive').timeBased()
    .onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(2).nearMinute(0)
    .inTimezone(WL.tz).create();
  ScriptApp.newTrigger('sendMonthlySummary').timeBased()
    .onMonthDay(1).atHour(8).nearMinute(0)
    .inTimezone(WL.tz).create();
  Logger.log('Triggers created: Friday e-mail from 5 PM once everyone clocked out, Sunday 2 AM backup, 1st of the month 8 AM summary. Saving a backup now…');
  backupToDrive();
}

// Every 15 minutes; does nothing except on Friday from WL.weeklyFrom (New York time), once per week.
// Sends the weekly report when nobody is clocked in (people in WL.noWait and salaried people are not waited for);
// from WL.weeklyLast it sends anyway (the report lists who is still clocked in).
function fridayCheck() {
  var now = new Date(), dow = Number(Utilities.formatDate(now, WL.tz, 'u')), hour = Number(Utilities.formatDate(now, WL.tz, 'H'));
  if (dow !== 5 || hour < WL.weeklyFrom) return;
  var props = PropertiesService.getScriptProperties(), key = Utilities.formatDate(wlWeek_(now).start, WL.tz, 'yyyy-MM-dd');
  if (props.getProperty('WEEKLY_SENT_FOR') === key) return;
  var pw = props.getProperty('WL_PASSWORD');
  if (!pw) throw new Error('Add the Script Property WL_PASSWORD (WorkLog admin password) first.');
  var token = wlSignIn_(WL.adminEmail, pw);
  var open = wlOpenPunches_(token, wlList_(token, 'helpers'));
  if (open.length && hour < WL.weeklyLast) { Logger.log('Waiting: still clocked in — ' + open.join(', ')); return; }
  sendWeeklyReport();
  props.setProperty('WEEKLY_SENT_FOR', key);
}
// names of the helpers with an open punch, without the people that are not waited for
function wlOpenPunches_(token, helpers) {
  var q = { structuredQuery: { from: [{ collectionId: 'entries' }], where: { unaryFilter: { op: 'IS_NULL', field: { fieldPath: 'endTime' } } } } };
  var j = wlFetch_(wlBase_() + ':runQuery', { method: 'post', contentType: 'application/json', headers: wlAuth_(token), payload: JSON.stringify(q) });
  var byId = {}; helpers.forEach(function (h) { byId[h.id] = h; });
  var names = {};
  (j || []).filter(function (r) { return r.document; }).map(function (r) { return wlDoc_(r.document); }).forEach(function (e) {
    var h = byId[e.helperId]; if (!h || h.inactive === true || h.salaried) return;
    var first = String(h.name || '').trim().split(/\s+/)[0].toLowerCase();
    if (WL.noWait.indexOf(first) >= 0) return;
    names[h.name || '?'] = 1;
  });
  return Object.keys(names);
}

// The weekly report. Run by fridayCheck on Friday; can also be run by hand from the editor (sends this week's report now).
function sendWeeklyReport() {
  var pw = PropertiesService.getScriptProperties().getProperty('WL_PASSWORD');
  if (!pw) throw new Error('Add the Script Property WL_PASSWORD (WorkLog admin password) first.');
  var token = wlSignIn_(WL.adminEmail, pw);
  var week = wlWeek_(new Date());
  var data = {
    helpers: wlList_(token, 'helpers'),
    projects: wlList_(token, 'projects'),
    payments: wlList_(token, 'payments'),
    advances: wlList_(token, 'advances'),
    settings: wlGet_(token, 'wl_config/settings') || {},
    entries: wlEntriesBetween_(token, week.start, week.end)
  };
  var rep = wlBuildReport(data, week, new Date());
  MailApp.sendEmail(WL.sendTo, rep.subject, rep.text, { htmlBody: rep.html, name: 'WorkLog' });
  Logger.log('Sent: ' + rep.subject);
}

// The Sunday job. Can also be run by hand (saves a backup now).
// Reads every collection (read only), writes one JSON file to Drive, keeps the newest WL.backupKeep files,
// and records the date in wl_config/backupInfo so the app's "backup" reminder knows it was done.
// If it fails, an e-mail says so (nothing in Firebase is changed).
function backupToDrive() {
  try {
    var pw = PropertiesService.getScriptProperties().getProperty('WL_PASSWORD');
    if (!pw) throw new Error('Add the Script Property WL_PASSWORD (WorkLog admin password) first.');
    var token = wlSignIn_(WL.adminEmail, pw);
    var out = wlBuildBackup_(token);
    var name = 'worklog-backup-' + Utilities.formatDate(new Date(), WL.tz, 'yyyy-MM-dd-HHmm') + '.json';
    var folder = wlFolder_();
    wlSaveFile_(folder, name, JSON.stringify(out));
    wlPrune_(folder);
    try { wlMarkBackup_(token, out.createdAt); } catch (e) { Logger.log('Backup saved, reminder date not updated: ' + e); }
    var total = 0; Object.keys(out.counts).forEach(function (k) { total += out.counts[k]; });
    var failed = Object.keys(out.failed);
    Logger.log('Backup saved: ' + name + ' · ' + total + ' records' + (failed.length ? ' · could not read: ' + failed.join(', ') : ''));
    if (failed.length) MailApp.sendEmail(WL.sendTo, 'WorkLog backup: some data could not be read',
      'The Sunday backup was saved in Drive (' + WL.backupFolder + '/' + name + '), but these parts could not be read:\n\n' +
      failed.map(function (k) { return k + ': ' + out.failed[k]; }).join('\n'), { name: 'WorkLog' });
    return name;
  } catch (e) {
    MailApp.sendEmail(WL.sendTo, '⚠️ WorkLog backup failed',
      'The automatic Sunday backup did not run:\n\n' + e + '\n\nNothing was changed. You can make a backup in the app: Settings → Data backup → Download.', { name: 'WorkLog' });
    throw e;
  }
}
// Same file format as the app (Settings → Data backup): {format:'wl-backup-v1', collections:{name:[{id,data}]}}
function wlBuildBackup_(token) {
  var out = { app: 'GreenIdea WorkLog + FieldBid', format: 'wl-backup-v1', createdAt: new Date().toISOString(), source: 'google-drive-auto', counts: {}, failed: {}, collections: {} };
  WL.backupCollections.forEach(function (col) {
    try {
      var docs = [], page = '', size = /photo/i.test(col) ? 25 : 300;   // photo documents are large: smaller pages
      do {
        var j = wlFetch_(wlBase_() + '/' + col + '?pageSize=' + size + (page ? '&pageToken=' + encodeURIComponent(page) : ''), { headers: wlAuth_(token) });
        (j.documents || []).forEach(function (d) {
          docs.push({ id: String(d.name || '').split('/').pop(), data: wlPlain_({ mapValue: { fields: d.fields || {} } }) });
        });
        page = j.nextPageToken || '';
      } while (page);
      out.collections[col] = docs; out.counts[col] = docs.length;
    } catch (e) { out.failed[col] = String(e && e.message || e); }
  });
  return out;
}
// Firestore value → the app's backup form (timestamps as {__ts: ISO}, like the app's own backup)
function wlPlain_(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return { __ts: new Date(v.timestampValue).toISOString() };
  if ('nullValue' in v) return null;
  if ('geoPointValue' in v) return { latitude: v.geoPointValue.latitude || 0, longitude: v.geoPointValue.longitude || 0 };
  if ('referenceValue' in v) return v.referenceValue;
  if ('bytesValue' in v) return v.bytesValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(wlPlain_);
  if ('mapValue' in v) { var o = {}, f = v.mapValue.fields || {}; Object.keys(f).forEach(function (k) { o[k] = wlPlain_(f[k]); }); return o; }
  return null;
}
// Drive through its web API with the script's own token: the permission is "drive.file" =
// only files and folders this script created (the backups), never the rest of the Drive.
function wlDrive_(method, url, body, type) {
  var opt = { method: method, muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } };
  if (body != null) { opt.payload = body; opt.contentType = type || 'application/json'; }
  var r = UrlFetchApp.fetch(url, opt), code = r.getResponseCode(), t = r.getContentText();
  if (code >= 300) throw new Error('Drive ' + code + ': ' + t.slice(0, 300));
  return t ? JSON.parse(t) : {};
}
function wlFolder_() {
  var q = "name='" + WL.backupFolder.replace(/'/g, "\\'") + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  var j = wlDrive_('get', 'https://www.googleapis.com/drive/v3/files?fields=files(id)&q=' + encodeURIComponent(q));
  if (j.files && j.files.length) return j.files[0].id;
  return wlDrive_('post', 'https://www.googleapis.com/drive/v3/files?fields=id', JSON.stringify({ name: WL.backupFolder, mimeType: 'application/vnd.google-apps.folder' })).id;
}
function wlSaveFile_(folderId, name, text) {
  var f = wlDrive_('post', 'https://www.googleapis.com/drive/v3/files?fields=id', JSON.stringify({ name: name, parents: [folderId], mimeType: 'application/json' }));
  wlDrive_('patch', 'https://www.googleapis.com/upload/drive/v3/files/' + f.id + '?uploadType=media', text, 'application/json');
  return f.id;
}
// keep the newest WL.backupKeep backup files in the folder; older ones go to the Drive trash (recoverable for 30 days)
function wlPrune_(folderId) {
  var q = "'" + folderId + "' in parents and name contains 'worklog-backup-' and trashed=false";
  var j = wlDrive_('get', 'https://www.googleapis.com/drive/v3/files?pageSize=200&orderBy=createdTime%20desc&fields=files(id,name)&q=' + encodeURIComponent(q));
  (j.files || []).filter(function (f) { return /^worklog-backup-.*\.json$/.test(f.name); }).slice(WL.backupKeep).forEach(function (f) {
    wlDrive_('patch', 'https://www.googleapis.com/drive/v3/files/' + f.id, JSON.stringify({ trashed: true }));
  });
}
// the only write: the date of the last backup, used by the app's Dashboard reminder
function wlMarkBackup_(token, at) {
  wlFetch_(wlBase_() + '/wl_config/backupInfo?updateMask.fieldPaths=at&updateMask.fieldPaths=by', {
    method: 'patch', contentType: 'application/json', headers: wlAuth_(token),
    payload: JSON.stringify({ fields: { at: { stringValue: at }, by: { stringValue: 'google-drive-auto' } } })
  });
}

// ───────────────────────── Monthly summary (1st of the month) ─────────────────────────
// Last month: payroll per helper (same overtime rule as the app: per week Mon–Sun, holidays never count),
// payments made, hours and labor per job, and the jobs marked Done whose last work day was in that month
// with the same profit math as the app's Analytics (labor + expenses + overhead + disposal still planned).
// Can be run by hand: it sends last month's summary.
function sendMonthlySummary() {
  var pw = PropertiesService.getScriptProperties().getProperty('WL_PASSWORD');
  if (!pw) throw new Error('Add the Script Property WL_PASSWORD (WorkLog admin password) first.');
  var token = wlSignIn_(WL.adminEmail, pw);
  var now = new Date(), y = Number(Utilities.formatDate(now, WL.tz, 'yyyy')), m = Number(Utilities.formatDate(now, WL.tz, 'M'));
  var range = { start: wlNyMidnight_(y, m - 1, 1), end: wlNyMidnight_(y, m, 1) };   // previous month (Date.UTC handles month 0)
  var data = {
    helpers: wlList_(token, 'helpers'), projects: wlList_(token, 'projects'), payments: wlList_(token, 'payments'),
    expenses: wlList_(token, 'projectExpenses'), entries: wlList_(token, 'entries'),
    settings: wlGet_(token, 'wl_config/settings') || {}
  };
  var rep = wlBuildMonthly(data, range);
  MailApp.sendEmail(WL.sendTo, rep.subject, rep.text, { htmlBody: rep.html, name: 'WorkLog' });
  Logger.log('Sent: ' + rep.subject);
}

function wlBuildMonthly(data, range) {
  var TH = (Number(data.settings.otThreshold) || 40) * 60, MULT = Number(data.settings.otMult) || 1.5;
  var hById = {}; data.helpers.forEach(function (h) { hById[h.id] = h; });
  function isHol(e) { return e.type === 'holiday' || e.category === 'holiday'; }
  function mins(e) { return e.endTime ? Math.max(0, Math.round((new Date(e.endTime) - new Date(e.startTime)) / 60000)) : 0; }
  function hm(x) { x = Math.round(x); return Math.floor(x / 60) + 'h ' + ('0' + (x % 60)).slice(-2) + 'm'; }
  function money(v) { var n = Math.round(v * 100) / 100, neg = n < 0; return (neg ? '−$' : '$') + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function esc(x) { return String(x == null ? '' : x).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  // labor of every finished entry (same as the app's wlLaborMap): per helper and week, in time order
  var wkCache = {};
  function wk(iso) { var k = Utilities.formatDate(new Date(iso), WL.tz, 'yyyy-MM-dd'); if (!(k in wkCache)) wkCache[k] = wlWeek_(new Date(iso)).start.getTime(); return wkCache[k]; }
  var groups = {}, cost = {};
  data.entries.forEach(function (e) { if (!e.endTime || !e.startTime) return; var g = e.helperId + '|' + wk(e.startTime); (groups[g] = groups[g] || []).push(e); });
  Object.keys(groups).forEach(function (g) {
    var used = 0;
    groups[g].sort(function (a, b) { return new Date(a.startTime) - new Date(b.startTime); }).forEach(function (e) {
      var m = mins(e), reg = m, ot = 0, h = hById[e.helperId], rate = h ? (Number(h.rate) || 0) : 0;
      if (!isHol(e)) { reg = Math.max(0, Math.min(m, TH - used)); ot = m - reg; used += m; }
      cost[e.id] = { m: m, reg: reg, ot: ot, hol: isHol(e) ? m : 0, cost: (reg / 60) * rate + (ot / 60) * rate * MULT };
    });
  });
  var inMonth = function (iso) { var t = new Date(iso); return t >= range.start && t < range.end; };
  var monthKey0 = Utilities.formatDate(range.start, WL.tz, 'yyyy-MM-dd'), monthKey1 = Utilities.formatDate(range.end, WL.tz, 'yyyy-MM-dd');
  var label = Utilities.formatDate(new Date(range.start.getTime() + 12 * 3600000), WL.tz, 'MMMM yyyy');

  // payroll per helper
  var P = {}, G = { m: 0, ot: 0, hol: 0, pay: 0, otExtra: 0, paid: 0 };
  data.entries.forEach(function (e) { var c = cost[e.id]; if (!c || !inMonth(e.startTime)) return;
    var R = P[e.helperId] || (P[e.helperId] = { m: 0, ot: 0, hol: 0, pay: 0, paid: 0 });
    var h = hById[e.helperId], rate = h ? (Number(h.rate) || 0) : 0;
    R.m += c.m; R.ot += c.ot; R.hol += c.hol; R.pay += c.cost; G.m += c.m; G.ot += c.ot; G.hol += c.hol; G.pay += c.cost; G.otExtra += (c.ot / 60) * rate * (MULT - 1); });
  data.payments.forEach(function (p) { var d = String(p.date || ''); if (d >= monthKey0 && d < monthKey1) { var R = P[p.helperId] || (P[p.helperId] = { m: 0, ot: 0, hol: 0, pay: 0, paid: 0 }); R.paid += Number(p.amount) || 0; G.paid += Number(p.amount) || 0; } });
  var prow = Object.keys(P).map(function (id) { var h = hById[id] || {}; return { name: h.name || '?', rate: Number(h.rate) || 0, salaried: !!h.salaried, r: P[id] }; })
    .filter(function (x) { return x.r.m || x.r.paid; }).sort(function (a, b) { return b.r.pay - a.r.pay; });

  // hours and labor per job this month
  var byProj = {}, projById = {}; data.projects.forEach(function (p) { projById[p.id] = p; });
  data.entries.forEach(function (e) { var c = cost[e.id]; if (!c || !e.projectId || !inMonth(e.startTime)) return; var J = byProj[e.projectId] || (byProj[e.projectId] = { m: 0, cost: 0 }); J.m += c.m; J.cost += c.cost; });
  var jobs = Object.keys(byProj).map(function (id) { var p = projById[id] || {}; return { name: p.name || 'Project', client: p.client || '', m: byProj[id].m, cost: byProj[id].cost, done: (p.status || 'active') === 'completed' }; })
    .sort(function (a, b) { return b.m - a.m; });

  // jobs finished last month (marked Done, last work day in the month): profit like the app's Analytics
  var lastWork = {}, laborByProj = {}, expByProj = {}, dispGot = {};
  data.entries.forEach(function (e) { if (!e.projectId || !e.startTime) return; if (!lastWork[e.projectId] || e.startTime > lastWork[e.projectId]) lastWork[e.projectId] = e.startTime; var c = cost[e.id]; if (c) laborByProj[e.projectId] = (laborByProj[e.projectId] || 0) + c.cost; });
  data.expenses.forEach(function (x) { if (!x.projectId) return; expByProj[x.projectId] = (expByProj[x.projectId] || 0) + (Number(x.amount) || 0); if (/dumpster|disposal|\bdump\b|dump run|junk|haul/i.test(String(x.desc || ''))) dispGot[x.projectId] = (dispGot[x.projectId] || 0) + (Number(x.amount) || 0); });
  var done = data.projects.filter(function (p) { if ((p.status || 'active') !== 'completed' || !(Number(p.budget) > 0)) return false;
      var lw = lastWork[p.id]; if (lw) return inMonth(lw); var st = String(p.start || ''); return st >= monthKey0 && st < monthKey1; })
    .map(function (p) { var det = (p.matBudget && p.matBudget.detail) || [], plan = 0; det.forEach(function (d) { if (d && d.key === 'dumpster') plan += Number(d.cost) || 0; });
      var disp = Math.max(0, plan - (dispGot[p.id] || 0)), labor = laborByProj[p.id] || 0, mat = expByProj[p.id] || 0, oh = Number(p.overhead) || 0, budget = Number(p.budget) || 0;
      var total = labor + mat + oh + disp, profit = budget - total;
      return { name: p.name || 'Project', client: (p.client || 'No Client').trim(), budget: budget, labor: labor, mat: mat + disp, oh: oh, profit: profit, margin: budget ? profit / budget * 100 : 0 }; })
    .sort(function (a, b) { return a.margin - b.margin; });
  var D = { budget: 0, profit: 0 }, byClient = {};
  done.forEach(function (j) { D.budget += j.budget; D.profit += j.profit; var k = j.client.toLowerCase(); var C = byClient[k] || (byClient[k] = { client: j.client, n: 0, budget: 0, profit: 0 }); C.n++; C.budget += j.budget; C.profit += j.profit; });
  var clients = Object.keys(byClient).map(function (k) { return byClient[k]; }).sort(function (a, b) { return b.profit - a.profit; });

  var th = 'style="text-align:left;padding:6px 8px;border-bottom:2px solid #1a6b2a;font-size:12px;color:#14532d"', td = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px"', tdr = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;text-align:right"';
  function sec(t) { return '<div style="margin:22px 0 6px;font-size:15px;font-weight:bold;color:#14532d">' + t + '</div>'; }
  function kpi(v, l, c) { return '<td style="padding:10px;border:1px solid #e5e7eb;border-radius:8px;text-align:center;width:25%"><div style="font-size:18px;font-weight:bold;color:' + (c || '#111') + '">' + v + '</div><div style="font-size:11px;color:#666">' + l + '</div></td>'; }
  // Margin level: below 10% below avg, 10-20% average, 20%+ above avg; red only for a loss.
  var mc = function (v) { return v < 0 ? '#b91c1c' : v >= 20 ? '#15803d' : v >= 10 ? '#a16207' : '#c2410c'; };
  var mtag = function (v) {
    var L = v < 0 ? ['loss', '#fee2e2', '#b91c1c'] : v < 10 ? ['below avg', '#ffedd5', '#c2410c'] : v < 20 ? ['average', '#fef9c3', '#a16207'] : ['above avg', '#dcfce7', '#15803d'];
    return '<span style="display:inline-block;margin-top:3px;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:bold;white-space:nowrap;background:' + L[1] + ';color:' + L[2] + '">' + v.toFixed(1) + '% · ' + L[0] + '</span>';
  };
  var pc = function (v) { return v < 0 ? '#b91c1c' : '#111'; };
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;color:#111">' +
    '<div style="background:#14532d;color:#fff;padding:14px 18px;border-radius:10px 10px 0 0"><div style="font-size:12px;opacity:.8;letter-spacing:.08em">GREEN IDEA INSULATION · WORKLOG</div><div style="font-size:20px;font-weight:bold;margin-top:2px">Monthly summary · ' + esc(label) + '</div></div>' +
    '<div style="padding:14px 18px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px">' +
    '<table style="width:100%;border-collapse:separate;border-spacing:6px"><tr>' + kpi(hm(G.m), 'Hours worked') + kpi(money(G.pay), 'Payroll (earned)') + kpi(G.ot ? hm(G.ot) : '—', 'Overtime' + (G.otExtra ? ' (+' + money(G.otExtra) + ')' : ''), G.ot ? '#b45309' : '#111') + kpi(done.length ? money(D.profit) : '—', done.length ? 'Profit · ' + done.length + ' job' + (done.length > 1 ? 's' : '') + ' done' : 'No job finished', done.length ? mc(D.budget ? D.profit / D.budget * 100 : 0) : '#111') + '</tr></table>';
  html += sec('👷 Payroll by helper');
  if (!prow.length) html += '<p style="font-size:13px;color:#666">No hours in ' + esc(label) + '.</p>';
  else {
    html += '<table style="border-collapse:collapse;width:100%"><tr><th ' + th + '>Helper</th><th ' + th + ' align="right">Hours</th><th ' + th + ' align="right">Overtime</th><th ' + th + ' align="right">Earned</th><th ' + th + ' align="right">Paid in month</th></tr>';
    prow.forEach(function (x) { var r = x.r;
      html += '<tr><td ' + td + '><b>' + esc(x.name) + '</b><br><span style="color:#777;font-size:11px">' + (x.salaried ? 'salaried' : '$' + x.rate + '/hr') + (r.hol ? ' · 🎉 ' + hm(r.hol) + ' holiday' : '') + '</span></td><td ' + tdr + '>' + hm(r.m) + '</td><td ' + tdr + '>' + (r.ot ? '<span style="color:#b45309">' + hm(r.ot) + '</span>' : '—') + '</td><td ' + tdr + '><b>' + money(r.pay) + '</b></td><td ' + tdr + '>' + (r.paid ? money(r.paid) : '—') + '</td></tr>'; });
    html += '<tr><td style="padding:8px;font-weight:bold;border-top:2px solid #1a6b2a">Total</td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a">' + hm(G.m) + '</td><td style="padding:8px;text-align:right;border-top:2px solid #1a6b2a">' + (G.ot ? hm(G.ot) : '—') + '</td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a">' + money(G.pay) + '</td><td style="padding:8px;text-align:right;border-top:2px solid #1a6b2a">' + money(G.paid) + '</td></tr></table>';
    html += '<p style="font-size:11px;color:#777;margin:4px 0 0">"Earned" = hours of the month at each rate, overtime after ' + (TH / 60) + 'h per week at ' + MULT + '×. "Paid in month" = payments dated in the month (they can cover other weeks).</p>';
  }
  html += sec('📁 Hours per job');
  if (!jobs.length) html += '<p style="font-size:13px;color:#666">No hours on jobs.</p>';
  else {
    html += '<table style="border-collapse:collapse;width:100%"><tr><th ' + th + '>Job</th><th ' + th + ' align="right">Hours</th><th ' + th + ' align="right">Labor</th></tr>';
    jobs.forEach(function (j) { html += '<tr><td ' + td + '>' + esc(j.name) + (j.client && j.client !== j.name ? ' <span style="color:#777;font-size:11px">· ' + esc(j.client) + '</span>' : '') + (j.done ? ' <span style="color:#15803d;font-size:11px">✓ done</span>' : '') + '</td><td ' + tdr + '>' + hm(j.m) + '</td><td ' + tdr + '>' + money(j.cost) + '</td></tr>'; });
    html += '</table>';
  }
  html += sec('✅ Jobs finished in ' + esc(label));
  if (!done.length) html += '<p style="font-size:13px;color:#666">No job marked Done with its last work day in this month.</p>';
  else {
    html += '<table style="border-collapse:collapse;width:100%"><tr><th ' + th + '>Job (lowest margin first)</th><th ' + th + ' align="right">Contract</th><th ' + th + ' align="right">Labor</th><th ' + th + ' align="right">Materials</th><th ' + th + ' align="right">Profit</th></tr>';
    done.forEach(function (j) { html += '<tr><td ' + td + '><b>' + esc(j.name) + '</b><br><span style="color:#777;font-size:11px">' + esc(j.client) + (j.oh ? ' · overhead ' + money(j.oh) : '') + '</span></td><td ' + tdr + '>' + money(j.budget) + '</td><td ' + tdr + '>' + money(j.labor) + '</td><td ' + tdr + '>' + money(j.mat) + '</td><td ' + tdr + '><b style="color:' + pc(j.profit) + '">' + money(j.profit) + '</b><br>' + mtag(j.margin) + '</td></tr>'; });
    html += '<tr><td style="padding:8px;font-weight:bold;border-top:2px solid #1a6b2a">Total</td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a">' + money(D.budget) + '</td><td colspan="2" style="border-top:2px solid #1a6b2a"></td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a;color:' + pc(D.profit) + '">' + money(D.profit) + '<br>' + mtag(D.budget ? D.profit / D.budget * 100 : 0) + '</td></tr></table>';
    html += sec('🏢 By client');
    html += '<table style="border-collapse:collapse;width:100%"><tr><th ' + th + '>Client</th><th ' + th + ' align="right">Jobs</th><th ' + th + ' align="right">Revenue</th><th ' + th + ' align="right">Profit</th><th ' + th + ' align="right">Margin</th></tr>';
    clients.forEach(function (c) { var mg = c.budget ? c.profit / c.budget * 100 : 0; html += '<tr><td ' + td + '>' + esc(c.client) + '</td><td ' + tdr + '>' + c.n + '</td><td ' + tdr + '>' + money(c.budget) + '</td><td ' + tdr + '>' + money(c.profit) + '</td><td ' + tdr + '>' + mtag(mg) + '</td></tr>'; });
    html += '</table>';
  }
  html += '<p style="margin-top:16px;font-size:12px;color:#777">Same numbers as WorkLog → More → Analytics. <a href="' + WL.appUrl + '">' + WL.appUrl + '</a></p></div></div>';
  var subject = 'WorkLog · Monthly summary ' + label + ' · payroll ' + money(G.pay) + (done.length ? ' · profit ' + money(D.profit) : '');
  var text = 'Monthly summary ' + label + '\n\nHours: ' + hm(G.m) + '\nPayroll earned: ' + money(G.pay) + '\nOvertime: ' + hm(G.ot) + '\nPaid in month: ' + money(G.paid) +
    '\n\n' + prow.map(function (x) { return x.name + ': ' + hm(x.r.m) + ' = ' + money(x.r.pay); }).join('\n') +
    (done.length ? '\n\nJobs finished: ' + done.length + ' · revenue ' + money(D.budget) + ' · profit ' + money(D.profit) + '\n' + done.map(function (j) { return j.name + ': ' + money(j.profit) + ' (' + j.margin.toFixed(1) + '%)'; }).join('\n') : '');
  return { subject: subject, html: html, text: text, totals: G, done: done, prow: prow, jobs: jobs };
}

// ───────────────────────── Firebase (REST) ─────────────────────────
function wlFetch_(url, opt) {
  opt = opt || {};
  opt.muteHttpExceptions = true;
  opt.headers = opt.headers || {};
  opt.headers.Referer = WL.appUrl;   // in case the web key only accepts the app's address
  var r = UrlFetchApp.fetch(url, opt), code = r.getResponseCode(), body = r.getContentText();
  if (code >= 300) throw new Error('Firebase ' + code + ': ' + body.slice(0, 300));
  return JSON.parse(body || '{}');
}
function wlSignIn_(email, pw) {
  var j = wlFetch_('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + WL.apiKey, {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ email: email, password: pw, returnSecureToken: true })
  });
  return j.idToken;
}
function wlBase_() { return 'https://firestore.googleapis.com/v1/projects/' + WL.projectId + '/databases/(default)/documents'; }
function wlAuth_(token) { return { Authorization: 'Bearer ' + token }; }
function wlList_(token, col) {
  var out = [], page = '';
  do {
    var j = wlFetch_(wlBase_() + '/' + col + '?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : ''), { headers: wlAuth_(token) });
    (j.documents || []).forEach(function (d) { out.push(wlDoc_(d)); });
    page = j.nextPageToken || '';
  } while (page);
  return out;
}
function wlGet_(token, path) {
  try { return wlDoc_(wlFetch_(wlBase_() + '/' + path, { headers: wlAuth_(token) })); } catch (e) { return null; }
}
function wlEntriesBetween_(token, s, e) {
  var q = { structuredQuery: { from: [{ collectionId: 'entries' }], where: { compositeFilter: { op: 'AND', filters: [
    { fieldFilter: { field: { fieldPath: 'startTime' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: s.toISOString() } } },
    { fieldFilter: { field: { fieldPath: 'startTime' }, op: 'LESS_THAN', value: { stringValue: e.toISOString() } } }
  ] } } } };
  var j = wlFetch_(wlBase_() + ':runQuery', { method: 'post', contentType: 'application/json', headers: wlAuth_(token), payload: JSON.stringify(q) });
  return (j || []).filter(function (r) { return r.document; }).map(function (r) { return wlDoc_(r.document); });
}
function wlDoc_(d) {
  var o = wlVal_({ mapValue: { fields: d.fields || {} } });
  o.id = String(d.name || '').split('/').pop();
  return o;
}
function wlVal_(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(wlVal_);
  if ('mapValue' in v) { var o = {}, f = v.mapValue.fields || {}; Object.keys(f).forEach(function (k) { o[k] = wlVal_(f[k]); }); return o; }
  return null;
}

// ───────────────────────── Report (same rules as the app) ─────────────────────────
// Monday 00:00 → next Monday 00:00, in New York time.
function wlWeek_(now) {
  var ymd = Utilities.formatDate(now, WL.tz, 'yyyy-MM-dd'), dow = Number(Utilities.formatDate(now, WL.tz, 'u')); // 1=Mon … 7=Sun
  var p = ymd.split('-').map(Number), mon = wlNyMidnight_(p[0], p[1], p[2] - (dow - 1));
  var next = wlNyMidnight_(p[0], p[1], p[2] - (dow - 1) + 7);
  return { start: mon, end: next };
}
// The instant of 00:00 New York time on y-m-d (handles daylight saving).
function wlNyMidnight_(y, m, d) {
  var guess = new Date(Date.UTC(y, m - 1, d, 5, 0, 0));   // 00:00 EST = 05:00 UTC
  var h = Number(Utilities.formatDate(guess, WL.tz, 'H'));
  if (h !== 0) guess = new Date(guess.getTime() - h * 3600000);
  return guess;
}
function wlFmtDay_(iso) { return Utilities.formatDate(new Date(iso), WL.tz, 'EEE, MMM d'); }
function wlFmtTime_(iso) { return Utilities.formatDate(new Date(iso), WL.tz, 'h:mm a'); }
function wlDayKey_(iso) { return Utilities.formatDate(new Date(iso), WL.tz, 'yyyy-MM-dd'); }

function wlBuildReport(data, week, now) {
  var TH = (Number(data.settings.otThreshold) || 40) * 60, MULT = Number(data.settings.otMult) || 1.5;
  var weekKey = Utilities.formatDate(week.start, WL.tz, 'yyyy-MM-dd');
  var lastDay = new Date(week.end.getTime() - 3600000);
  var label = Utilities.formatDate(week.start, WL.tz, 'MMM d') + ' – ' + Utilities.formatDate(lastDay, WL.tz, 'MMM d, yyyy');
  var projName = {}; data.projects.forEach(function (p) { projName[p.id] = p.name || '—'; });
  var CAT = { maintenance: 'Maintenance', shop: 'Warehouse', supplies: 'Supplies run', holiday: '🎉 Paid holiday' };
  function job(e) { return e.projectId ? (projName[e.projectId] || 'Project') : (e.category ? (CAT[e.category] || e.category) : 'No project'); }
  function isHol(e) { return e.type === 'holiday' || e.category === 'holiday'; }
  function mins(e) { return e.endTime ? Math.max(0, Math.round((new Date(e.endTime) - new Date(e.startTime)) / 60000)) : 0; }
  function hm(m) { return Math.floor(m / 60) + 'h ' + ('0' + (m % 60)).slice(-2) + 'm'; }
  function money(v) { return '$' + (Math.round(v * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  var byH = {};
  data.entries.forEach(function (e) { (byH[e.helperId] = byH[e.helperId] || []).push(e); });
  var rows = [], G = { m: 0, reg: 0, ot: 0, hol: 0, pay: 0, paid: 0, due: 0 }, openList = [];
  data.helpers.slice().sort(function (a, b) { return String(a.name || '') < String(b.name || '') ? -1 : 1; }).forEach(function (h) {
    var L = (byH[h.id] || []).slice().sort(function (a, b) { return new Date(a.startTime) - new Date(b.startTime); });
    if (!L.length) return;
    var rate = Number(h.rate) || 0, used = 0, R = { name: h.name || '?', rate: rate, salaried: !!h.salaried, m: 0, reg: 0, ot: 0, hol: 0, pay: 0, days: {}, keys: [] };
    L.forEach(function (e) {
      if (!e.endTime) { openList.push((h.name || '?') + ' (since ' + wlFmtDay_(e.startTime) + ' ' + wlFmtTime_(e.startTime) + ')'); return; }
      var m = mins(e), reg = m, ot = 0;
      if (isHol(e)) R.hol += m; else { reg = Math.max(0, Math.min(m, TH - used)); ot = m - reg; used += m; }
      var pay = (reg / 60) * rate + (ot / 60) * rate * MULT;
      R.m += m; R.reg += reg; R.ot += ot; R.pay += pay;
      var k = wlDayKey_(e.startTime), D = R.days[k];
      if (!D) { D = R.days[k] = { label: wlFmtDay_(e.startTime), m: 0, ot: 0, pay: 0, jobs: [] }; R.keys.push(k); }
      D.m += m; D.ot += ot; D.pay += pay; var j = job(e); if (D.jobs.indexOf(j) < 0) D.jobs.push(j);
    });
    if (!R.m) return;
    R.pay = Math.round(R.pay * 100) / 100;
    var paid = 0, gross = 0;
    data.payments.forEach(function (p) { if (p.helperId === h.id && p.week === weekKey) { paid += Number(p.amount) || 0; gross += (p.gross != null ? Number(p.gross) : Number(p.amount)) || 0; } });
    R.paid = Math.round(paid * 100) / 100; R.due = Math.max(0, Math.round((R.pay - gross) * 100) / 100);
    var adv = 0; data.advances.forEach(function (a) { if (a.helperId === h.id) adv += (a.type === 'advance' ? 1 : -1) * (Number(a.amount) || 0); });
    R.adv = Math.max(0, Math.round(adv * 100) / 100);
    G.m += R.m; G.reg += R.reg; G.ot += R.ot; G.hol += R.hol; G.pay += R.pay; G.paid += R.paid; G.due += R.due;
    rows.push(R);
  });

  var subject = 'WorkLog · Weekly hours ' + label + ' · ' + money(G.pay);
  var th = 'style="text-align:left;padding:6px 8px;border-bottom:2px solid #1a6b2a;font-size:12px;color:#14532d"', td = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px"', tdr = 'style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-size:13px;text-align:right"';
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;color:#111">' +
    '<div style="background:#14532d;color:#fff;padding:14px 18px;border-radius:10px 10px 0 0"><div style="font-size:12px;opacity:.8;letter-spacing:.08em">GREEN IDEA INSULATION · WORKLOG</div><div style="font-size:20px;font-weight:bold;margin-top:2px">Weekly hours · ' + esc(label) + '</div></div>' +
    '<div style="padding:14px 18px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 10px 10px">' +
    '<p style="margin:0 0 12px;font-size:13px;color:#555">Hours up to ' + esc(Utilities.formatDate(now, WL.tz, 'EEE MMM d, h:mm a')) + '. Overtime after ' + (TH / 60) + 'h per week (Mon–Sun) at ' + MULT + '×; paid holidays never count toward overtime.</p>';
  if (!rows.length) html += '<p>No hours recorded this week.</p>';
  else {
    html += '<table style="border-collapse:collapse;width:100%"><tr><th ' + th + '>Helper</th><th ' + th + ' align="right">Hours</th><th ' + th + ' align="right">Overtime</th><th ' + th + ' align="right">Pay</th><th ' + th + ' align="right">Paid</th><th ' + th + ' align="right">To pay</th></tr>';
    rows.forEach(function (R) {
      html += '<tr><td ' + td + '><b>' + esc(R.name) + '</b><br><span style="color:#777;font-size:11px">' + (R.salaried ? 'salaried' : '$' + R.rate + '/hr') + (R.hol ? ' · 🎉 ' + hm(R.hol) + ' holiday' : '') + (R.adv ? ' · advance balance ' + money(R.adv) : '') + '</span></td>' +
        '<td ' + tdr + '>' + hm(R.m) + '</td><td ' + tdr + '>' + (R.ot ? '<span style="color:#b45309">' + hm(R.ot) + '</span>' : '—') + '</td><td ' + tdr + '><b>' + money(R.pay) + '</b></td><td ' + tdr + '>' + (R.paid ? money(R.paid) : '—') + '</td><td ' + tdr + '>' + (R.due ? '<b style="color:#b45309">' + money(R.due) + '</b>' : (R.pay ? '<span style="color:#15803d">✓</span>' : '—')) + '</td></tr>';
    });
    html += '<tr><td style="padding:8px;font-weight:bold;border-top:2px solid #1a6b2a">Total</td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a">' + hm(G.m) + '</td><td style="padding:8px;text-align:right;border-top:2px solid #1a6b2a">' + (G.ot ? hm(G.ot) : '—') + '</td><td style="padding:8px;text-align:right;font-weight:bold;border-top:2px solid #1a6b2a">' + money(G.pay) + '</td><td style="padding:8px;text-align:right;border-top:2px solid #1a6b2a">' + (G.paid ? money(G.paid) : '—') + '</td><td style="padding:8px;text-align:right;font-weight:bold;color:#b45309;border-top:2px solid #1a6b2a">' + (G.due ? money(G.due) : '✓') + '</td></tr></table>';
    rows.forEach(function (R) {
      html += '<div style="margin-top:18px;font-size:14px;font-weight:bold;color:#14532d">' + esc(R.name) + ' · ' + hm(R.m) + ' · ' + money(R.pay) + '</div><table style="border-collapse:collapse;width:100%;margin-top:4px">';
      R.keys.forEach(function (k) { var D = R.days[k];
        html += '<tr><td ' + td + ' width="110">' + esc(D.label) + '</td><td ' + td + '><span style="color:#555">' + esc(D.jobs.join(' · ')) + '</span></td><td ' + tdr + '>' + hm(D.m) + (D.ot ? ' <span style="color:#b45309;font-size:11px">(OT ' + hm(D.ot) + ')</span>' : '') + '</td><td ' + tdr + '>' + money(D.pay) + '</td></tr>'; });
      html += '</table>';
    });
  }
  if (openList.length) html += '<p style="margin-top:16px;padding:10px 12px;background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;font-size:13px">⏱ Still clocked in (not in the totals): ' + esc(openList.join(', ')) + '</p>';
  html += '<p style="margin-top:16px;font-size:12px;color:#777">Open WorkLog → Reports → Summary to pay each week. <a href="' + WL.appUrl + '">' + WL.appUrl + '</a></p></div></div>';

  var text = 'Weekly hours ' + label + '\n\n' + rows.map(function (R) { return R.name + ': ' + hm(R.m) + (R.ot ? ' (OT ' + hm(R.ot) + ')' : '') + ' = ' + money(R.pay) + (R.due ? ' · to pay ' + money(R.due) : ''); }).join('\n') +
    '\n\nTotal: ' + hm(G.m) + ' = ' + money(G.pay) + (G.due ? ' · to pay ' + money(G.due) : '') + (openList.length ? '\n\nStill clocked in: ' + openList.join(', ') : '');
  return { subject: subject, html: html, text: text, total: G, rows: rows };
}
