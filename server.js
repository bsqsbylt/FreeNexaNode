// FreeNexaNode: NexaCloud 免费容器上的 VLESS+WS 节点。
// Node 外壳只做三件事:发订阅、转发 WebSocket 给本机 Xray、守护 Xray 进程。
const http = require('http');
try { require('./monitor'); } catch (e) { console.error('monitor  load failed', e.message); }
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const UUID = (process.env.UUID || '').trim();
const PORT = parseInt(process.env.PORT || '3000', 10);
const XRAY_PORT = 10000;
const XHTTP_PORT = 10001;
const XHTTP_PATH = '/' + UUID + '-xhttp';
const XRAY_BIN = process.env.XRAY_BIN || path.join(__dirname, 'xray', 'xray');
const WS_PATH = '/' + UUID;
const EARLY_DATA = 2048;

if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(UUID)) {
  console.error('环境变量 UUID 必须是合法 UUID,请在 NexaCloud 控制台添加:名字 UUID,值填你的 UUID');
  process.exit(1);
}

function writeConfig() {
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [{
      listen: '127.0.0.1',
      port: XRAY_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: {
        network: 'ws',
        wsSettings: { path: WS_PATH, maxEarlyData: EARLY_DATA, earlyDataHeaderName: 'Sec-WebSocket-Protocol' },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
      }, {
      // XHTTP 入站:普通 HTTP 请求形态,绕开平台反代对 WebSocket 的限制
      listen: '127.0.0.1',
      port: XHTTP_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID }], decryption: 'none' },
      streamSettings: {
        network: 'xhttp',
        xhttpSettings: { path: XHTTP_PATH, mode: 'packet-up' },
      },
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    }],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }],
  };
  const file = path.join(os.tmpdir(), 'freenexanode-config.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return file;
}

let xrayProc = null;
let restartDelay = 1000;
function startXray(configFile) {
  xrayProc = spawn(XRAY_BIN, ['run', '-c', configFile], {
    cwd: path.dirname(XRAY_BIN),
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log('[xray] started, pid', xrayProc.pid);
  const stable = setTimeout(() => { restartDelay = 1000; }, 60000);
  let restarting = false;
  const restart = (why) => {
    if (restarting) return;
    restarting = true;
    clearTimeout(stable);
    console.warn(`[xray] ${why}, restarting in ${restartDelay}ms`);
    setTimeout(() => startXray(configFile), restartDelay);
    restartDelay = Math.min(restartDelay * 2, 30000);
  };
  xrayProc.on('error', (e) => restart(`spawn failed: ${e.message}`));
  xrayProc.on('exit', (code, signal) => restart(`exited (code=${code} signal=${signal})`));
}

// 订阅节点:XHTTP 直连 + WS 直连 + Cloudflare 优选入口(域名确认走 CF 前置)。
// 环境变量 YX 可覆盖优选列表,格式 IP:端口,IP:端口(端口可省,默认 443)。
const DEFAULT_YX = [
  '104.16.123.96:443', '104.17.209.21:443', '104.18.32.7:443', '104.19.45.10:443',
  '104.20.18.5:443', '104.21.64.1:443', '104.24.112.9:443', '104.25.80.3:443',
  '104.26.10.8:443', '104.27.200.4:443', '172.64.155.209:443', '172.66.40.12:443',
  '162.159.38.1:443', '162.159.44.1:443', '198.41.208.1:443',
  '104.16.80.1:8443', '104.19.120.1:2053', '104.24.60.1:2083',
  ];
function buildNodes(host) {
  const nodes = [
    { name: 'FreeNexaNode-XHTTP', server: host, port: 443, transport: 'xhttp' },
    { name: 'FreeNexaNode-WS-备用', server: host, port: 443, transport: 'ws' },
  ];
  const yxList = (process.env.YX || '').trim()
    ? process.env.YX.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_YX;
  yxList.forEach((item, i) => {
    const m = item.match(/^(.+?)(?::(\d+))?$/);
    if (m) nodes.push({ name: `FreeNexaNode-优选${i + 1}`, server: m[1], port: Number(m[2] || 443), transport: 'xhttp' });
  });
  return nodes;
}

function vlessLink(node, host) {
  const params = new URLSearchParams({
    encryption: 'none', security: 'tls', sni: host, fp: 'chrome',
    type: node.transport, host,
    path: node.transport === 'xhttp' ? XHTTP_PATH : `${WS_PATH}?ed=${EARLY_DATA}`,
    ...(node.transport === 'xhttp' ? { mode: 'packet-up' } : {}),
  });
  const server = net.isIPv6(node.server) ? `[${node.server}]` : node.server;
  return `vless://${UUID}@${server}:${node.port}?${params.toString()}#${encodeURIComponent(node.name)}`;
}

function clashConfig(nodes, host) {
  const j = JSON.stringify;
  const proxies = nodes.map((n) => `  - ${j({
    name: n.name, type: 'vless', server: n.server, port: n.port, uuid: UUID, udp: true,
    tls: true, servername: host, 'client-fingerprint': 'chrome', network: n.transport,
    ...(n.transport === 'xhttp'
      ? { 'xhttp-opts': { path: XHTTP_PATH, host, mode: 'packet-up' } }
      : { 'ws-opts': { path: WS_PATH, headers: { Host: host }, 'max-early-data': EARLY_DATA, 'early-data-header-name': 'Sec-WebSocket-Protocol' } }),
  })}`).join('\n');
  const names = nodes.map((n) => j(n.name)).join(', ');
  return `mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver: [223.5.5.5, 119.29.29.29]
  nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query']
proxies:
${proxies}
proxy-groups:
  - {name: 节点选择, type: select, proxies: [自动选择, ${names}]}
  - {name: 自动选择, type: url-test, url: 'https://www.gstatic.com/generate_204', interval: 1800, lazy: true, tolerance: 50, proxies: [${names}]}
rules:
  - GEOIP,LAN,DIRECT,no-resolve
  - GEOSITE,cn,DIRECT
  - GEOIP,CN,DIRECT
  - MATCH,节点选择
`;
}

function singboxConfig(allNodes, host) {
  const nodes = allNodes.filter((n) => n.transport === 'ws');
  const outbounds = nodes.map((n) => ({
    type: 'vless', tag: n.name, server: n.server, server_port: n.port, uuid: UUID,
    tls: { enabled: true, server_name: host, utls: { enabled: true, fingerprint: 'chrome' } },
    transport: { type: 'ws', path: WS_PATH, headers: { Host: host }, max_early_data: EARLY_DATA, early_data_header_name: 'Sec-WebSocket-Protocol' },
  }));
  const tags = nodes.map((n) => n.name);
  return JSON.stringify({
    log: { level: 'warn' },
    dns: {
      servers: [
        { type: 'https', tag: 'remote', server: '1.1.1.1', detour: '节点选择' },
        { type: 'https', tag: 'local', server: '223.5.5.5' },
      ],
      rules: [{ rule_set: 'geosite-cn', server: 'local' }],
      final: 'remote', strategy: 'ipv4_only',
    },
    inbounds: [
      { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'], auto_route: true, strict_route: true },
      { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 },
    ],
    outbounds: [
      { type: 'selector', tag: '节点选择', outbounds: ['自动选择', ...tags] },
      { type: 'urltest', tag: '自动选择', outbounds: tags, url: 'https://www.gstatic.com/generate_204', interval: '5m', tolerance: 50 },
      ...outbounds,
      { type: 'direct', tag: 'direct' },
    ],
    route: {
      rule_set: [
        { tag: 'geosite-cn', type: 'remote', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs', download_detour: '节点选择' },
        { tag: 'geoip-cn', type: 'remote', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs', download_detour: '节点选择' },
      ],
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, outbound: 'direct' },
        { rule_set: ['geosite-cn', 'geoip-cn'], outbound: 'direct' },
      ],
      final: '节点选择', auto_detect_interface: true, default_domain_resolver: 'local',
    },
  }, null, 2);
}

const HOME_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>山茶小站</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f7f3ec;color:#3d362c;display:grid;place-items:center;min-height:100vh}
main{max-width:560px;padding:40px 28px;text-align:center}h1{font-size:34px;margin:0 0 14px}p{line-height:1.9;color:#6b6152}</style></head>
<body><main><h1>山茶小站</h1><p>记录山里的茶、雨后的路,和一些慢慢来的日子。<br>站点建设中,敬请期待。</p></main></body></html>`;

const server = http.createServer((req, res) => {
  const host = (req.headers.host || 'localhost').split(':')[0];
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    const alive = xrayProc ? xrayProc.exitCode === null : false;
    if (alive === false) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('xray down'); }
    const probe = net.connect(XHTTP_PORT, '127.0.0.1');
    probe.setTimeout(2000);
    const fail = function () { probe.destroy(); if (res.headersSent === false) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('xray unreachable'); } };
    probe.on('connect', function () { probe.destroy(); res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
    probe.on('timeout', fail);
    probe.on('error', fail);
    return;
    }
  if (url.pathname === `/${UUID}/sub`) {
    const nodes = buildNodes(host);
    const target = (url.searchParams.get('target') || '').toLowerCase();
    const headers = { 'cache-control': 'no-store', 'profile-update-interval': '6', 'x-robots-tag': 'noindex' };
    let body;
    if (['clash', 'clashmeta', 'mihomo', 'stash'].includes(target)) {
      headers['Content-Type'] = 'text/yaml; charset=utf-8';
      body = clashConfig(nodes, host);
    } else {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      body = Buffer.from(nodes.map((n) => vlessLink(n, host)).join('\n')).toString('base64');
    }
    res.writeHead(200, headers);
    return res.end(body);
  }
  if (url.pathname === `/${UUID}`) {
    const base = `https://${host}/${UUID}/sub`;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end([
      'FreeNexaNode 订阅链接(复制到 v2rayN / v2rayNG 添加订阅):',
      base, '',
      'Clash / mihomo 订阅:',
      `${base}?target=clash`, '',
     `订阅里共 ${buildNodes(host).length} 个节点。`,
    ].join('\n'));
  }
  if (url.pathname.startsWith(XHTTP_PATH)) {
    const upstream = http.request({
      host: '127.0.0.1', port: XHTTP_PORT, method: req.method, path: req.url,
      headers: { ...req.headers, host: req.headers.host },
    }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HOME_PAGE);
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== WS_PATH) return socket.destroy();
  socket.setNoDelay(true);
  const upstream = net.connect(XRAY_PORT, '127.0.0.1', () => {
    upstream.setNoDelay(true);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.listen(PORT, '0.0.0.0', () => console.log(`[http] listening on ${PORT}`));
startXray(writeConfig());

process.on('SIGTERM', () => {
  if (xrayProc) xrayProc.kill('SIGTERM');
  process.exit(0);
});
