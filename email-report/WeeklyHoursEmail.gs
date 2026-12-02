//
// WorkLog · Weekly hours e-mail (Google Apps Script)
//
// Every Friday around 6:30 PM (New York time) this script reads the week's hours from the WorkLog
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
  appUrl: 'https://uelitonscs-netizen.github.io/Greenideaworklog/'
};

// Run once: creates the Friday e-mail trigger (about 6:30 PM, Google runs it within ±15 min)
// and the Sunday backup trigger (about 2 AM), then saves a first backup in Drive right away.
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var f = t.getHandlerFunction();
    if (f === 'sendWeeklyReport' || f === 'backupToDrive') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('sendWeeklyReport').timeBased()
    .onWeekDay(ScriptApp.WeekDay.FRIDAY).atHour(18).nearMinute(30)
    .inTimezone(WL.tz).create();
  ScriptApp.newTrigger('backupToDrive').timeBased()
    .onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(2).nearMinute(0)
    .inTimezone(WL.tz).create();
  Logger.log('Triggers created: Friday 6:30 PM e-mail, Sunday 2 AM backup. Saving a first backup now…');
  backupToDrive();
}

// The Friday job. Can also be run by hand from the editor (sends this week's report now).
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
  GmailApp.sendEmail(WL.sendTo, rep.subject, rep.text, { htmlBody: rep.html, name: 'WorkLog' });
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
    folder.createFile(name, JSON.stringify(out), 'application/json');
    wlPrune_(folder);
    try { wlMarkBackup_(token, out.createdAt); } catch (e) { Logger.log('Backup saved, reminder date not updated: ' + e); }
    var total = 0; Object.keys(out.counts).forEach(function (k) { total += out.counts[k]; });
    var failed = Object.keys(out.failed);
    Logger.log('Backup saved: ' + name + ' · ' + total + ' records' + (failed.length ? ' · could not read: ' + failed.join(', ') : ''));
    if (failed.length) GmailApp.sendEmail(WL.sendTo, 'WorkLog backup: some data could not be read',
      'The Sunday backup was saved in Drive (' + WL.backupFolder + '/' + name + '), but these parts could not be read:\n\n' +
      failed.map(function (k) { return k + ': ' + out.failed[k]; }).join('\n'), { name: 'WorkLog' });
    return name;
  } catch (e) {
    GmailApp.sendEmail(WL.sendTo, '⚠️ WorkLog backup failed',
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
function wlFolder_() {
  var it = DriveApp.getFoldersByName(WL.backupFolder);
  return it.hasNext() ? it.next() : DriveApp.createFolder(WL.backupFolder);
}
// keep the newest WL.backupKeep backup files in the folder; older ones go to the Drive trash (recoverable for 30 days)
function wlPrune_(folder) {
  var files = [], it = folder.getFiles();
  while (it.hasNext()) { var f = it.next(); if (/^worklog-backup-.*\.json$/.test(f.getName())) files.push(f); }
  files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  files.slice(WL.backupKeep).forEach(function (f) { f.setTrashed(true); });
}
// the only write: the date of the last backup, used by the app's Dashboard reminder
function wlMarkBackup_(token, at) {
  wlFetch_(wlBase_() + '/wl_config/backupInfo?updateMask.fieldPaths=at&updateMask.fieldPaths=by', {
    method: 'patch', contentType: 'application/json', headers: wlAuth_(token),
    payload: JSON.stringify({ fields: { at: { stringValue: at }, by: { stringValue: 'google-drive-auto' } } })
  });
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
