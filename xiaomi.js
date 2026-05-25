#!/usr/bin/env node
// xiaomi — Xiaomi MiWiFi router CLI (BE10000 Pro / AX series)
// Usage: xiaomi <command> [subcommand] [args...]

const VERSION = '1.0.0';
const SESSION_FILE = (process.env.HOME || require('os').homedir()) + '/.xiaomi-session';
const ROUTER_IP = process.env.XIAOMI_IP || '192.168.31.1';
const KEY = 'a2ffa5c9be07488bbb04a3a47d3c5f6a';
const DEVICE_ID = '1c:1d:d3:e0:c1:48';

// ---- Crypto ----
const crypto = require('crypto');
function sha256(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function mkNonce() {
  return `0_${DEVICE_ID}_${Math.floor(Date.now() / 1000)}_${Math.floor(Math.random() * 10000)}`;
}

// ---- Transport (auto direct vs SSH relay) ----
const { execFileSync, execSync } = require('child_process');
const SSH_HOST = process.env.XIAOMI_SSH || 'neojenkins-relay';
const USE_SSH = process.env.XIAOMI_SSH !== 'direct';

function curlExec(url, opts = '') {
  const cmd = `curl -sk --max-time 10 ${opts} '${url}'`;
  if (USE_SSH) {
    return execSync(`ssh -o ConnectTimeout=10 -o BatchMode=yes ${SSH_HOST} "${cmd}"`, {
      encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024,
    });
  }
  return execSync(cmd, {
    encoding: 'utf8', timeout: 10000, maxBuffer: 10 * 1024 * 1024,
  });
}
function apiGet(stok, path) {
  const url = `http://${ROUTER_IP}/cgi-bin/luci/;stok=${stok}/api/${path}`;
  return JSON.parse(curlExec(url));
}
function apiPost(path, data) {
  const url = `http://${ROUTER_IP}/cgi-bin/luci/api/${path}`;
  return JSON.parse(curlExec(url, `-d '${data}'`));
}

// ---- Session ----
function load() { try { const fs = require('fs'); return fs.existsSync(SESSION_FILE) ? JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) : null; } catch { return null; } }
function save(s) { const fs = require('fs'); fs.writeFileSync(SESSION_FILE, JSON.stringify(s)); try { fs.chmodSync(SESSION_FILE, 0o600); } catch {} }
function clearSession() { try { require('fs').unlinkSync(SESSION_FILE); } catch {} }

async function login(pwd) {
  const nonce = mkNonce();
  const hash = sha256(nonce + sha256(pwd + KEY));
  const r = await apiPost('xqsystem/login', `username=admin&password=${hash}&logtype=2&nonce=${nonce}`);
  if (r.code !== 0) throw new Error(`Login failed (code ${r.code})`);
  return r.token;
}

async function checkStok(stok) {
  try { const r = await apiGet(stok, 'xqsystem/init_info'); return r.code === 0; } catch { return false; }
}

async function getStok() {
  const s = load();
  if (!s?.stok) throw new Error('Not logged in. Run: xiaomi login -p <password>');
  if (await checkStok(s.stok)) return s.stok;
  if (!s.pwd) throw new Error('Session expired. Run: xiaomi login -p <password>');
  const stok = await login(s.pwd);
  save({ stok, pwd: s.pwd });
  return stok;
}

async function reauth(pwd) {
  const stok = await login(pwd);
  save({ stok, pwd });
  return stok;
}

// ---- Commands ----
async function cmdLogin(pwd) {
  if (!pwd) {
    try { pwd = require('readline').createInterface({ input: process.stdin, output: process.stderr }).question('Password: '); } catch {}
    if (!pwd) throw new Error('Password required. Use: xiaomi login -p <password>');
  }
  const stok = await login(pwd);
  save({ stok, pwd });
  const info = await apiGet(stok, 'xqsystem/init_info');
  const d = info.displayName || info.model || 'Xiaomi Router';
  console.log(`Logged in to ${d}`);
  console.log(`Firmware: ${info.romversion || '?'}`);
}

function cmdLogout() {
  clearSession();
  console.log('Logged out.');
}

function fmtSpeed(bytesPerSec) {
  const v = parseInt(bytesPerSec);
  if (!v) return '';
  if (v >= 1048576) return (v / 1048576).toFixed(1) + 'MB/s';
  if (v >= 1024) return (v / 1024).toFixed(0) + 'KB/s';
  return v + 'B/s';
}

async function cmdStatus(stok) {
  const [info, devlist, status, lanwan] = await Promise.all([
    apiGet(stok, 'xqsystem/init_info'),
    apiGet(stok, 'xqsystem/device_list?all=0'),
    apiGet(stok, 'misystem/status'),
    apiGet(stok, 'xqsystem/lan_wan'),
  ]);

  console.log(info.displayName || info.model || 'Xiaomi Router');
  console.log(`  Firmware  ${info.romversion || '?'}  (${info.hardware || '?'})`);
  console.log(`  Name      ${info.routername || '?'}`);
  console.log(`  Mesh      ${info.isSupportMesh ? 'Yes' : 'No'}  │  Nodes: ${(info.mesh_nodes || []).length}`);
  console.log(`  Features  ${(info.features?.wifi || {}).wifi50 ? '5GHz ✓' : '5GHz ✗'}  │  ${(info.features?.wifi || {}).wifi_mu_mimo ? 'MU-MIMO ✓' : ''}  │  ${info.support160M ? '160MHz ✓' : ''}`);

  const wan = lanwan?.wan || {};
  console.log(`  WAN       ↓${fmtSpeed(wan.downspeed)}  ↑${fmtSpeed(wan.upspeed)}`);
  console.log(`            Max: ↓${fmtSpeed(wan.maxdownloadspeed)}  ↑${fmtSpeed(wan.maxuploadspeed)}`);
  console.log(`            Total: ↓${formatBytes(wan.download)}  ↑${formatBytes(wan.upload)}`);

  const st = status?.dev || [];
  const dl = devlist?.list || [];

  // Merge device list + status by MAC
  const devMap = new Map();
  for (const d of dl) {
    devMap.set(d.mac.toUpperCase(), { ...d, ...(st.find(s => s.mac.toUpperCase() === d.mac.toUpperCase()) || {}) });
  }
  for (const s of st) {
    if (!devMap.has(s.mac.toUpperCase())) {
      devMap.set(s.mac.toUpperCase(), s);
    }
  }

  const devices = Array.from(devMap.values()).sort((a, b) => (a.ip || 'z').localeCompare(b.ip || 'z'));

  console.log(`\n  Devices (${devices.length})`);
  console.log(`  TYPE  NAME                             IP              MAC                SPEED`);
  console.log(`  ────  ───────────────────────────────  ──────────────  ─────────────────  ─────`);
  for (const d of devices) {
    const port = parseInt(d.port) || 0;
    const type = d.isap ? 'AP  ' : port === 0 ? 'ETH' : port === 2 || port === 7 ? '2.4G' : port === 1 || port === 5 || port === 6 ? '5G ' : '  ?';
    const name = ((d.devname || d.hostname || d.origin_name || '').replace(/\*/g, '') || 'unnamed');
    const ip = d.ip || '-';
    const mac = d.mac || '-';
    const ds = parseInt(d.downspeed) || 0;
    const up = parseInt(d.upspeed) || 0;
    const speed = ds || up ? `${fmtSpeed(ds)}` : '';
    const active = ds > 1000 ? ' ⚡' : ds > 0 ? ' 📶' : '';
    console.log(`  ${type}  ${name.padEnd(32)} ${ip.padEnd(15)} ${mac.padEnd(18)} ${speed}${active}`);
  }
}

async function cmdDevices(stok) {
  const [devlist, status] = await Promise.all([
    apiGet(stok, 'xqsystem/device_list?all=0'),
    apiGet(stok, 'misystem/status'),
  ]);
  const dl = devlist?.list || [];
  const st = status?.dev || [];

  const devMap = new Map();
  for (const d of dl) devMap.set(d.mac.toUpperCase(), d);
  for (const s of st) {
    if (!devMap.has(s.mac.toUpperCase())) devMap.set(s.mac.toUpperCase(), s);
    else Object.assign(devMap.get(s.mac.toUpperCase()), s);
  }
  const devices = Array.from(devMap.values()).sort((a, b) => (a.ip || 'z').localeCompare(b.ip || 'z'));

  for (const d of devices) {
    const p = parseInt(d.port) || 0;
    const type = d.isap ? 'AP' : p === 0 ? 'ETH' : p === 2 || p === 7 ? '2.4G' : p === 1 || p === 5 || p === 6 ? '5G' : '?';
    const name = ((d.devname || d.hostname || d.origin_name || '').replace(/\*/g, '') || 'unnamed');
    const ds = parseInt(d.downspeed) || 0;
    const speed = ds ? ` ↓${fmtSpeed(ds)}` : '';
    console.log(`${type}  ${name}  ${d.ip || '-'}  ${d.mac}${speed}`);
  }
}

async function cmdTopology(stok) {
  const [info, devlist, status, lanwan, parentList] = await Promise.all([
    apiGet(stok, 'xqsystem/init_info'),
    apiGet(stok, 'xqsystem/device_list?all=0'),
    apiGet(stok, 'misystem/status'),
    apiGet(stok, 'xqsystem/lan_wan'),
    apiGet(stok, 'misystem/devicelist'),
  ]);

  const wan = lanwan?.wan || {};
  const dl = devlist?.list || [];
  const st = status?.dev || [];
  const pl = parentList?.devicelist || parentList?.list || [];

  // Build parent map from devicelist {mac -> parentMac}
  const parentMap = new Map();
  for (const p of pl) {
    if (p.parent) parentMap.set(p.mac.toUpperCase(), p.parent.toUpperCase());
  }

  // Merge device_list + status + parent
  const devMap = new Map();
  for (const d of dl) devMap.set(d.mac.toUpperCase(), d);
  for (const s of st) {
    if (!devMap.has(s.mac.toUpperCase())) devMap.set(s.mac.toUpperCase(), s);
    else Object.assign(devMap.get(s.mac.toUpperCase()), s);
  }
  // Apply parent mapping
  for (const [mac, parent] of parentMap) {
    if (devMap.has(mac)) devMap.get(mac).parent = parent;
  }

  const devices = Array.from(devMap.values());
  const mainDevices = devices.filter(d => !d.isap && !d.parent);
  const apDevices = devices.filter(d => d.isap);
  const childDevices = devices.filter(d => !d.isap && d.parent);

  console.log(`\n  🌐 Internet`);
  console.log(`  ════════════`);
  console.log(`  │  WAN ↓${fmtSpeed(wan.downspeed)} ↑${fmtSpeed(wan.upspeed)}`);
  console.log(`  │`);
  console.log(`  📡 ${info.displayName || 'Xiaomi Router'}  (${info.hardware || '?'})`);
  console.log(`  │   📦 ${info.romversion || '?'}  │  📛 "${info.routername || '?'}"  │  ${info.support160M ? '160MHz ✓' : ''}`);
  console.log(`  │`);

  // Main router devices
  const pEth = d => (parseInt(d.port)||0) === 0;
  const p5g = d => [1,5,6].includes(parseInt(d.port)||0);
  const p2g = d => [2,7].includes(parseInt(d.port)||0);
  const eth = mainDevices.filter(pEth);
  const wifi5 = mainDevices.filter(p5g);
  const wifi2 = mainDevices.filter(p2g);

  for (const [label, devs] of [['🖥️  Wired', eth], ['📱 5GHz', wifi5], ['🏠 2.4GHz', wifi2]]) {
    if (devs.length) {
      console.log(`  ├── ${label} (${devs.length})`);
      devs.forEach((d, i) => {
        const prefix = i === devs.length - 1 ? '└──' : '├──';
        const name = ((d.devname || d.hostname || d.origin_name || '').replace(/\*/g, '') || 'unnamed');
        const ds = parseInt(d.downspeed) || 0;
        const sp = ds ? ` ↓${fmtSpeed(ds)}` : '';
        console.log(`  │   ${prefix} ${name}  ${d.ip || '-'}  ${d.mac}${sp}`);
      });
      console.log(`  │`);
    }
  }

  // AP / Mesh nodes
  for (let ni = 0; ni < apDevices.length; ni++) {
    const ap = apDevices[ni];
    const apDevs = childDevices.filter(d => d.parent?.toUpperCase() === ap.mac?.toUpperCase());
    const isLast = ni === apDevices.length - 1;
    console.log(`  ├── 🛰️  ${ap.devname || ap.hostname || 'Mesh Node'}  ${ap.ip || '?'}  (${ap.mac})`);
    console.log(`  │   ├── clients: ${apDevs.length}`);
    for (const [label, devs] of [
      ['🖥️  Wired', apDevs.filter(pEth)],
      ['📱 5GHz', apDevs.filter(p5g)],
      ['🏠 2.4GHz', apDevs.filter(p2g)],
    ]) {
      if (devs.length) {
        console.log(`  │   ├── ${label} (${devs.length})`);
        devs.forEach((d, i) => {
          const prefix = i === devs.length - 1 ? '└──' : '├──';
          const name = ((d.devname || d.hostname || d.origin_name || '').replace(/\*/g, '') || 'unnamed');
          const ds = parseInt(d.downspeed) || 0;
          const sp = ds ? ` ↓${fmtSpeed(ds)}` : '';
          console.log(`  │   │   ${prefix} ${name}  ${d.ip || '-'}  ${d.mac}${sp}`);
        });
      }
    }
    if (!isLast) console.log(`  │`);
  }
  console.log();
}

async function cmdWan(stok) {
  const [lanwan, info] = await Promise.all([
    apiGet(stok, 'xqsystem/lan_wan'),
    apiGet(stok, 'xqsystem/init_info'),
  ]);
  const w = lanwan?.wan || {};
  console.log(`WAN  ↓${fmtSpeed(w.downspeed)}  ↑${fmtSpeed(w.upspeed)}`);
  console.log(`     Max:  ↓${fmtSpeed(w.maxdownloadspeed)}  ↑${fmtSpeed(w.maxuploadspeed)}`);
  console.log(`     Total: ↓${formatBytes(w.download)}  ↑${formatBytes(w.upload)}`);
  console.log(`Router  ${info.displayName || '?'}  FW ${info.romversion || '?'}  ${info.hardware || '?'}`);
}

async function cmdInfo(stok) {
  const [info, ni] = await Promise.all([
    apiGet(stok, 'xqsystem/init_info'),
    apiGet(stok, 'xqsystem/fac_info'),
  ]);
  console.log(JSON.stringify({ ...info, fac: ni }, null, 2));
}

async function cmdApi(stok, jsonStr) {
  let body, module;
  try { body = JSON.parse(jsonStr); } catch {
    // Treat as raw path
    module = jsonStr;
  }
  if (module) {
    const r = await apiGet(stok, module);
    console.log(JSON.stringify(r, null, 2));
  } else {
    // JSON body: { module: { params } }
    throw new Error('api with JSON body not yet implemented. Use: xiaomi api <module/path>');
  }
}

function formatBytes(n) {
  const v = parseInt(n) || 0;
  if (v >= 1073741824) return (v / 1073741824).toFixed(1) + 'GB';
  if (v >= 1048576) return (v / 1048576).toFixed(1) + 'MB';
  if (v >= 1024) return (v / 1024).toFixed(0) + 'KB';
  return v + 'B';
}

function showHelp(cmd) {
  if (cmd === 'login') { console.log(`xiaomi login -p <password>

  Log in to the router and save credentials.
  The router is accessed ${USE_SSH ? `via SSH relay (${SSH_HOST} → ${ROUTER_IP})` : `directly at ${ROUTER_IP}`}. Set XIAOMI_SSH=direct for local access.`); }
  else if (cmd === 'logout') { console.log(`xiaomi logout

  Clear saved credentials.`); }
  else if (cmd === 'status') { console.log(`xiaomi status

  Show router summary + all connected devices with real-time speed.`); }
  else if (cmd === 'devices') { console.log(`xiaomi devices

  List all connected devices.`); }
  else if (cmd === 'topology') { console.log(`xiaomi topology

  Show network tree with router, AP/mesh nodes, and devices.`); }
  else if (cmd === 'wan') { console.log(`xiaomi wan

  Show WAN (internet) connection speed and totals.`); }
  else if (cmd === 'info') { console.log(`xiaomi info

  Dump full router info (init_info + fac_info) as JSON.`); }
  else if (cmd === 'api') { console.log(`xiaomi api <module/path>

  Call any API endpoint directly.

  Example:
    xiaomi api xqsystem/device_list?all=0
    xiaomi api misystem/status
    xiaomi api xqsystem/lan_wan`); }
  else {
    console.log(`xiaomi — Xiaomi MiWiFi Router CLI  v${VERSION}

  USAGE
    xiaomi <command> [args...]

  AUTH
    xiaomi login -p <password>     Log in and save credentials
    xiaomi logout                  Clear saved credentials

  READ
    xiaomi status                  Router summary + all devices
    xiaomi topology                Network tree
    xiaomi devices                 List all connected devices
    xiaomi wan                     WAN/LAN speed and totals
    xiaomi info                    Full system info (JSON)

  ADVANCED
    xiaomi api <path>              Raw API query

  FLAGS
    -p, --password <pwd>           Password (only for login)
    --help, help [cmd]             Show help
    --version                      Show version

  ENV
    XIAOMI_IP                      Router IP (default: ${ROUTER_IP})
    XIAOMI_SSH                     SSH relay host (set to "direct" to skip SSH)

  EXAMPLES
    xiaomi login -p mypassword
    xiaomi status
    xiaomi topology
    xiaomi api misystem/status
  `);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flags = { help: false, version: false, cmdHelp: null, pwd: null };
  const pos = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') { flags.help = true; continue; }
    if (args[i] === '--version') { flags.version = true; continue; }
    if (args[i] === '-p' || args[i] === '--password') { flags.pwd = args[++i]; continue; }
    if (args[i] === 'help') { flags.help = true; flags.cmdHelp = args[i + 1]; i++; continue; }
    pos.push(args[i]);
  }

  if (flags.version) { console.log(`xiaomi v${VERSION}`); process.exit(0); }
  if (flags.help) { showHelp(flags.cmdHelp || ''); process.exit(0); }

  const cmd = pos[0];

  if (cmd === 'login') { await cmdLogin(flags.pwd); process.exit(0); }
  if (cmd === 'logout') { cmdLogout(); process.exit(0); }

  let stok;
  try {
    if (flags.pwd) { stok = await reauth(flags.pwd); } else { stok = await getStok(); }
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }

  try {
    switch (cmd) {
      case 'status': await cmdStatus(stok); break;
      case 'devices': await cmdDevices(stok); break;
      case 'topology': await cmdTopology(stok); break;
      case 'wan': await cmdWan(stok); break;
      case 'info': await cmdInfo(stok); break;
      case 'api': await cmdApi(stok, pos[1] || ''); break;
      default: showHelp(''); process.exit(cmd ? 1 : 0);
    }
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
