'use strict';
// Optional CF monitor reporter, adapted from bsqsbylt/web-service.
// The cf-probe agent runs in the foreground and registers itself in
// auto-discovery mode (empty SERVER_ID plus NAME; the server creates the
// entry on first report and the agent writes the assigned id back into
// its config file). Everything deployment-specific comes from the
// environment: set SVC_MON_URL and SVC_MON_KEY to enable it, optionally
// SVC_MON_NAME to override the display name. No monitor URL or secret is
// hard-coded here, and without both variables the reporter never starts,
// so the node itself is unaffected. A crashing reporter is restarted
// with backoff and never takes the main process down.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const MON_URL = (process.env.SVC_MON_URL || '').trim();
const MON_KEY = (process.env.SVC_MON_KEY || '').trim();
const MON_NAME = (process.env.SVC_MON_NAME || 'nexa-us').trim();
const MON_DIR = path.join(os.tmpdir(), 'nexa-monitor');
const MON_BIN = path.join(MON_DIR, 'agent');
const MON_CFG = path.join(MON_DIR, 'config.conf');
let monFastExits = 0;

function monLog(msg) { console.log('[monitor] ' + msg); }
function monWrite(data) {
  const text = String(data).split(MON_KEY).join('***');
  process.stdout.write('[monitor] ' + text);
}

function monDownload(url, dest, redirects, done) {
  https.get(url, { headers: { 'User-Agent': 'nexa-monitor-bootstrap' } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
      res.resume();
      return monDownload(res.headers.location, dest, redirects - 1, done);
    }
    if (res.statusCode !== 200) { res.resume(); return done(new Error('HTTP ' + res.statusCode)); }
    const out = fs.createWriteStream(dest, { mode: 0o755 });
    res.pipe(out);
    out.on('finish', () => out.close(() => done(null)));
    out.on('error', done);
  }).on('error', done);
}

function monEnsureBinary(cb) {
  try { fs.mkdirSync(MON_DIR, { recursive: true }); } catch (e) {}
  if (fs.existsSync(MON_BIN)) return cb(null);
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const url = 'https://github.com/huilang-me/cfsm-agent/releases/latest/download/cf-probe-linux-' + arch;
  monDownload(url, MON_BIN + '.tmp', 5, (err) => {
    if (err) return cb(err);
    try {
      fs.renameSync(MON_BIN + '.tmp', MON_BIN);
      fs.chmodSync(MON_BIN, 0o755);
      cb(null);
    } catch (e) { cb(e); }
  });
}

function monEnsureConfig() {
  let serverId = '';
  try {
    const m = fs.readFileSync(MON_CFG, 'utf8').match(/^SERVER_ID="([^"]*)"/m);
    if (m) serverId = m[1];
  } catch (e) {}
  const lines = [
    'SERVER_ID="' + serverId + '"',
    'NAME="' + MON_NAME + '"',
    'SECRET="' + MON_KEY + '"',
    'WORKER_URL="' + MON_URL + '"',
    'COLLECT_INTERVAL="0"',
    'REPORT_INTERVAL="60"',
    'RESET_DAY="1"',
    'CONNECTION_MODE="auto"',
    'PING_MODE="tcp"',
    'CONFIG_MD5="none"',
    'AUTO_UPDATE="0"',
    '',
  ];
  fs.writeFileSync(MON_CFG, lines.join('\n'), { mode: 0o600 });
}

function monStart() {
  if (!MON_URL || !MON_KEY) return;
  monEnsureBinary((err) => {
    if (err) { monLog('setup failed: ' + err.message + ' (retry in 60s)'); setTimeout(monStart, 60000); return; }
    try { monEnsureConfig(); } catch (e) { monLog('config failed: ' + e.message); return; }
    const started = Date.now();
    const child = spawn(MON_BIN, ['run', '-config', MON_CFG], { cwd: MON_DIR });
    child.stdout.on('data', monWrite);
    child.stderr.on('data', monWrite);
    child.on('error', (e) => monLog('spawn error: ' + e.message));
    child.on('exit', (code, sig) => {
      // Fast repeated exits usually mean the name is already taken or the
      // server refused registration: back off instead of looping.
      if (Date.now() - started < 20000) { monFastExits++; } else { monFastExits = 0; }
      const delay = monFastExits >= 3 ? 600000 : 15000;
      monLog('reporter exited code=' + code + ' sig=' + sig + ' (restart in ' + Math.round(delay / 1000) + 's)');
      setTimeout(monStart, delay);
    });
  });
}

if (MON_URL && MON_KEY) {
  monLog('enabled as ' + MON_NAME + ' (auto-discovery)');
  setTimeout(monStart, 4000);
} else {
  monLog('disabled (SVC_MON_URL/SVC_MON_KEY not set)');
}
