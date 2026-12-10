/**
 * ExportPilot AI — Google Sheets + Gmail bridge.
 *
 * Paste this into Extensions → Apps Script of your ledger Google Sheet.
 * 1. Project Settings → Script properties:
 *      BRIDGE_TOKEN = <same random string as BRIDGE_TOKEN on the server>
 *      AGENCY_URL   = https://<your-app>.onrender.com
 *      BOSS_EMAIL   = you@gmail.com
 * 2. Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone → copy the /exec URL
 *    into the server env var SHEETS_BRIDGE_URL.
 * 3. Run `installDailyTrigger` once (authorise Gmail + Sheets + UrlFetch).
 */

function props_() { return PropertiesService.getScriptProperties(); }

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (headers && sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#0f3d3e').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  return sh;
}

function doPost(e) {
  var body = JSON.parse(e.postData.contents || '{}');
  if (body.token !== props_().getProperty('BRIDGE_TOKEN')) return json_({ ok: false, error: 'bad token' });
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    switch (body.action) {
      case 'ping':
        return json_({ ok: true, sheet: SpreadsheetApp.getActiveSpreadsheet().getUrl() });
      case 'upsertTask': {
        var sh = sheet_(body.sheet, body.headers);
        var last = sh.getLastRow();
        var ids = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
        var rowIndex = -1;
        for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(body.key)) { rowIndex = i + 2; break; }
        if (rowIndex === -1) sh.appendRow(body.row);
        else sh.getRange(rowIndex, 1, 1, body.row.length).setValues([body.row]);
        colourStatus_(sh, rowIndex === -1 ? sh.getLastRow() : rowIndex, body.row[6]);
        return json_({ ok: true });
      }
      case 'append':
        sheet_(body.sheet, body.headers).appendRow(body.row);
        return json_({ ok: true });
      case 'sendEmail':
        MailApp.sendEmail({ to: body.to || props_().getProperty('BOSS_EMAIL'), subject: body.subject, htmlBody: body.html });
        return json_({ ok: true });
      case 'dump': {
        var out = {};
        ['Ledger', 'Leads', 'Posts', 'Chat'].forEach(function (n) {
          var s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(n);
          if (!s || s.getLastRow() < 2) { out[n] = []; return; }
          var v = s.getDataRange().getValues();
          var h = v.shift();
          // Sheets may turn ISO timestamps into Date cells: send them back as ISO strings.
          out[n] = v.map(function (r) { var o = {}; h.forEach(function (k, j) { o[k] = r[j] instanceof Date ? r[j].toISOString() : String(r[j]); }); return o; });
        });
        return json_({ ok: true, sheets: out });
      }
      default:
        return json_({ ok: false, error: 'unknown action ' + body.action });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function colourStatus_(sh, row, status) {
  var colours = { 'Queued': '#e8eaed', 'In Progress': '#fff4cc', 'Blocked': '#fde2e1', 'Completed': '#dff5e3' };
  sh.getRange(row, 7).setBackground(colours[status] || null);
}

/** Daily status bulletin: asks the agency for today's report and emails it. */
function sendDailyReport() {
  var p = props_();
  var url = p.getProperty('AGENCY_URL') + '/api/bridge/daily-report?token=' + encodeURIComponent(p.getProperty('BRIDGE_TOKEN'));
  // First call may wake a sleeping free-tier server; retry a few times.
  var res, attempt;
  for (attempt = 0; attempt < 4; attempt++) {
    try {
      res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (res.getResponseCode() === 200) break;
    } catch (e) {}
    Utilities.sleep(20000);
  }
  if (!res || res.getResponseCode() !== 200) {
    MailApp.sendEmail(p.getProperty('BOSS_EMAIL'), 'ExportPilot AI — daily report FAILED', 'Agency server did not answer: ' + url);
    return;
  }
  var data = JSON.parse(res.getContentText());
  MailApp.sendEmail({ to: p.getProperty('BOSS_EMAIL'), subject: data.subject, htmlBody: data.html });
}

function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'sendDailyReport') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('sendDailyReport').timeBased().everyDays(1).atHour(19).create();
  sendDailyReport(); // send one right away so you can verify
}
