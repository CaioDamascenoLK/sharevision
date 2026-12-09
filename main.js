// ShareVision (PC): manda a tela e o som do computador pra uma TV Android pela rede.
//
// Como as peças conversam:
//   1. Achar TVs: o PC grita {"t":"find"} em broadcast UDP na porta 47810 e cada TV responde
//      com nome, versão e porta. Só o PC pergunta, então o Windows não pede liberação de firewall.
//   2. Sinalização: o PC abre uma conexão TCP com a TV (porta 47812) e troca linhas JSON
//      (offer / answer / ice). Quem tem servidor é a TV, de novo pra não esbarrar no firewall.
//   3. Vídeo e som: WebRTC direto entre os dois (H.264 de preferência, decodificado pelo chip da TV).
const { app, BrowserWindow, ipcMain, desktopCapturer, session, Tray, Menu, nativeImage, powerSaveBlocker, shell, screen } = require('electron');
const dgram = require('dgram');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { NativeStream } = require('./native');
let autoUpdater = null;
try { autoUpdater = require('electron-updater').autoUpdater; } catch { /* rodando sem o pacote */ }

// Sem isso o Chrome esconde o IP local atrás de um nome .local, e a TV nem sempre resolve.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');
// Continua capturando e mandando quadros com a janela minimizada ou escondida na bandeja.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const PORT_FIND = 47810;
const PORT_SIG = 47812;

let win = null, tray = null, quitting = false;
const CFG_FILE = () => path.join(app.getPath('userData'), 'config.json');
let cfg = { quality: 'fluido', audio: 'tv', codec: 'auto', manualIps: [], lastTv: null, autoReconnect: true };
function loadCfg() { try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CFG_FILE(), 'utf8')) }; } catch { } }
function saveCfg() { try { fs.writeFileSync(CFG_FILE(), JSON.stringify(cfg, null, 2)); } catch { } }

const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };

// ---------- achar TVs ----------
const tvs = new Map(); // id -> {id,name,ip,port,ver,busy,seen,manual}
let udp = null;

function broadcastAddrs() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & m[i]) | (~m[i] & 255)).join('.'));
    }
  }
  return [...out];
}

function startFinder() {
  udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('error', e => console.warn('udp', e.message));
  udp.on('message', (buf, rinfo) => {
    let m; try { m = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (m.sv !== 1 || m.t !== 'tv' || !m.id) return;
    const old = tvs.get(m.id);
    tvs.set(m.id, { id: m.id, name: m.name || 'TV', ip: rinfo.address, port: m.port || PORT_SIG, ver: m.ver || '?',
      busy: !!m.busy, w: m.w, h: m.h, seen: Date.now(), manual: cfg.manualIps.includes(rinfo.address) });
    // Qualquer mudança (inclusive a versão do app depois de atualizar) vai pra tela.
    if (!old || old.ip !== rinfo.address || old.busy !== !!m.busy || old.name !== m.name || old.ver !== (m.ver || '?') || old.w !== m.w || old.h !== m.h) pushTvs();
  });
  udp.bind(0, () => { try { udp.setBroadcast(true); } catch { } find(); });
  setInterval(find, 2000);
  setInterval(() => {
    let changed = false;
    for (const [id, t] of tvs) if (Date.now() - t.seen > 7000) { tvs.delete(id); changed = true; }
    if (changed) pushTvs();
  }, 1000);
}

function find() {
  if (!udp) return;
  const msg = Buffer.from(JSON.stringify({ sv: 1, t: 'find', pc: os.hostname() }));
  for (const a of broadcastAddrs()) udp.send(msg, PORT_FIND, a, () => { });
  for (const ip of cfg.manualIps) udp.send(msg, PORT_FIND, ip, () => { });
}

function pushTvs() { send('tvs', [...tvs.values()].sort((a, b) => a.name.localeCompare(b.name))); }

// ---------- sinalização (TCP com a TV) ----------
let sock = null, sockTv = null;

function connectTv(id) {
  return new Promise((resolve, reject) => {
    const tv = tvs.get(id);
    if (!tv) return reject(new Error('Essa TV sumiu da rede.'));
    closeSock();
    const s = net.connect({ host: tv.ip, port: tv.port });
    s.setNoDelay(true);
    let buf = '', ok = false;
    const t = setTimeout(() => { if (!ok) { s.destroy(); reject(new Error('A TV não respondeu.')); } }, 4000);
    s.on('connect', () => {
      ok = true; clearTimeout(t); sock = s; sockTv = id;
      cfg.lastTv = id; saveCfg();
      s.write(JSON.stringify({ t: 'hello', pc: os.hostname(), ver: app.getVersion(), tvIp: tv.ip }) + '\n');
      resolve({ name: tv.name, ip: tv.ip });
    });
    s.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        fromTv(m);
      }
    });
    s.on('error', e => { if (!ok) { clearTimeout(t); reject(new Error('Não deu pra conectar na TV (' + e.code + ').')); } });
    s.on('close', () => { if (sock === s) { sock = null; sockTv = null; send('sig:closed'); } });
  });
}

// ---------- atualizar o app da TV pelo PC ----------
// Abre uma conexão só pra isso, pede "update" e repassa o andamento (que a TV manda de volta).
const updSocks = new Map();
function updateTv(id) {
  const tv = tvs.get(id);
  if (!tv) return false;
  if (updSocks.has(id)) return true;
  const s = net.connect({ host: tv.ip, port: tv.port });
  s.setNoDelay(true);
  updSocks.set(id, s);
  let buf = '', resposta = false;
  const fim = () => { updSocks.delete(id); try { s.destroy(); } catch { } };
  // Versões antigas da TV (até 0.2.1) não entendem o pedido: nada volta.
  const t = setTimeout(() => { if (!resposta) { send('tvupd', { id, s: 'antiga' }); fim(); } }, 9000);
  s.on('connect', () => {
    s.write(JSON.stringify({ t: 'hello', pc: os.hostname(), ver: app.getVersion() }) + '\n');
    s.write(JSON.stringify({ t: 'update' }) + '\n');
  });
  s.on('data', d => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.t !== 'upd') continue;
      resposta = true;
      send('tvupd', { id, s: m.s, p: m.p, m: m.m });
      if (m.s === 'erro' || m.s === 'em-dia') { clearTimeout(t); fim(); }
    }
  });
  // A TV fecha a conexão quando o app reinicia pra se atualizar.
  s.on('close', () => { clearTimeout(t); if (updSocks.get(id) === s) { updSocks.delete(id); if (resposta) send('tvupd', { id, s: 'reiniciando' }); } });
  s.on('error', () => { clearTimeout(t); send('tvupd', { id, s: 'erro', m: 'não conectou na TV' }); fim(); });
  return true;
}

// Mensagens que chegam da TV pela conexão de controle. Controle, mouse e teclas vão direto pro
// ajudante do Windows, sem passar pela janela (menos atraso).
const ENTRADA = new Set(['p', 'px', 'mm', 'mb', 'wh', 'key']);
function fromTv(m) {
  if (ENTRADA.has(m.t)) { onInput(m); if (m.t !== 'px') return; }
  if (m.t === 'nst') { if (nativo) nativo.tvStats(m); return; }
  if (m.t === 'pong') { if (nativo && m.ts) nativo.setRtt(Date.now() - m.ts); return; }
  send('sig', m);
}
setInterval(() => { if (sock) { try { sock.write(JSON.stringify({ t: 'ping', ts: Date.now() }) + '\n'); } catch { } } }, 1000);

// ---------- Modo Jogo nativo ----------
let nativo = null;
const NQ = {
  jogo: { fps: 60, br: 20e6, h: 1080 },
  fluido: { fps: 60, br: 15e6, h: 1080 },
  nitido: { fps: 30, br: 20e6, h: 1440 },
  leve: { fps: 30, br: 6e6, h: 720 },
  maximo: { fps: 60, br: 35e6, h: 2160 },
};
function getNativo() {
  if (nativo) return nativo;
  nativo = new NativeStream(app.getPath('userData'));
  nativo.on('state', st => send('native', { kind: 'state', ...st }));
  nativo.on('stats', st => send('native', { kind: 'stats', ...st }));
  nativo.on('log', m => send('native', { kind: 'log', m }));
  return nativo;
}
async function startNativo(o) {
  const tv = tvs.get(sockTv);
  if (!tv) throw new Error('sem conexão com a TV');
  // Qual monitor: a posição da tela escolhida entre as telas (o FFmpeg conta igual ao Windows).
  const telas = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
  let idx = Math.max(0, telas.findIndex(t => t.id === o.sourceId));
  if (!o.sourceId || !o.sourceId.startsWith('screen:')) idx = 0; // janela: usa a tela principal
  const src = telas[idx];
  const disp = screen.getAllDisplays().find(d => src && String(d.id) === String(src.display_id)) || screen.getPrimaryDisplay();
  const screenH = Math.round(disp.size.height * disp.scaleFactor);
  const q = { ...(NQ[o.quality] || NQ.jogo) };
  q.h = Math.min(q.h, screenH, Math.min(tv.w || 9999, tv.h || 9999));
  const teste = process.env.SV_TEST_NATIVE ? { ffmpeg: 'ffmpeg', only: ['x264'], input: ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60'] } : {};
  await getNativo().start({ ip: tv.ip, idx, q, screenH, ...teste });
  return { idx, screenH };
}

function closeSock() {
  if (!sock) return;
  const s = sock; sock = null; sockTv = null;
  try { s.end(JSON.stringify({ t: 'bye' }) + '\n'); } catch { }
  setTimeout(() => s.destroy(), 300);
}

// ---------- captura ----------
let pick = { id: null, audio: 'tv' };

async function listSources() {
  const srcs = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true });
  return srcs
    .filter(s => s.name && !/^ShareVision$/i.test(s.name))
    .map(s => ({ id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
}

function setupCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (req, cb) => {
    try {
      const srcs = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const src = srcs.find(s => s.id === pick.id) || srcs.find(s => s.id.startsWith('screen:')) || srcs[0];
      const out = { video: src };
      // Som do PC (loopback) só existe no Windows. "Só na TV" silencia o PC enquanto transmite.
      if (process.platform === 'win32' && pick.audio !== 'off') out.audio = pick.audio === 'tv' ? 'loopbackWithMute' : 'loopback';
      cb(out);
    } catch (e) { console.warn('captura', e); cb({}); }
  });
}

// ---------- controle e mouse (ajudante do Windows) ----------
// Um PowerShell que fica aberto e compila um pedacinho de C#: cria os controles de Xbox
// virtuais (driver ViGEmBus) e mexe o mouse. Os comandos vão um por linha.
let helper = null, helperStatus = process.platform === 'win32' ? 'iniciando' : 'so-windows', helperRestart = null;
const vendorDir = () => app.isPackaged ? path.join(process.resourcesPath, 'vendor') : path.join(__dirname, 'vendor');
function installerPath() {
  for (const ext of ['.exe', '.msi']) { const f = path.join(vendorDir(), 'ViGEmBus_setup' + ext); if (fs.existsSync(f)) return f; }
  return null;
}

function startHelper() {
  if (process.platform !== 'win32' || helper) return;
  const tmp = path.join(app.getPath('userData'), 'helper.ps1');
  try { fs.writeFileSync(tmp, fs.readFileSync(path.join(__dirname, 'src/helper.ps1'), 'utf8')); } catch (e) { helperStatus = 'erro'; return; }
  const dll = path.join(vendorDir(), 'Nefarius.ViGEm.Client.dll');
  const h = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp, '-Dll', dll], { windowsHide: true });
  helper = h;
  let buf = '';
  h.stdout.on('data', d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (l.startsWith('READY ')) { helperStatus = l.slice(6); pushHelper(); }
      else if (l.startsWith('PAD+ ')) mainLog('controle virtual ' + (+l.slice(5) + 1) + ' ligado no Windows');
      else if (l.startsWith('PAD- ')) mainLog('controle virtual ' + (+l.slice(5) + 1) + ' desligado no Windows');
      else if (l.startsWith('ERR ')) mainLog('ajudante: ' + l.slice(4));
      else if (l.startsWith('R ')) {
        // Vibração pedida pelo jogo: direto pra TV pela conexão de controle.
        const [, pi, big, small] = l.split(' ');
        if (cfg.rumble === false) continue;
        if (sock) { try { sock.write(JSON.stringify({ t: 'rumble', i: +pi, l: +big, s: +small }) + '\n'); } catch { } }
      }
      else if (l) console.log('[ajudante]', l);
    }
  });
  h.stderr.on('data', d => console.warn('[ajudante]', d.toString()));
  h.on('exit', code => { if (helper === h) { mainLog('o ajudante do controle parou (código ' + code + '), reiniciando'); helper = null; if (helperStatus === 'ok') helperStatus = 'caiu'; pushHelper(); if (!quitting) setTimeout(startHelper, 2000); } });
}

function restartHelper() {
  if (helper) { const h = helper; helper = null; try { h.stdin.write('Q\n'); } catch { } setTimeout(() => h.kill(), 500); }
  helperStatus = 'iniciando'; pushHelper();
  setTimeout(startHelper, 700);
}

function helperSend(line) { if (process.env.SV_LOG_INPUT) console.log('INPUT ' + line); if (helper) { try { helper.stdin.write(line + '\n'); } catch { } } }
function pushHelper() { send('helper', { status: helperStatus, installer: !!installerPath() }); }

const padOffTimers = [null, null, null, null];
function mainLog(m) { send('mainlog', m); }
const int = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v || 0)));
const TECLAS = new Set([176, 177, 178, 179, 173, 174, 175]); // mídia e volume
function onInput(m) {
  switch (m.t) {
    case 'p': {
      const v = m.v || [];
      const slot = int(v[0], 0, 3);
      if (padOffTimers[slot]) { padOffTimers[slot] = null; mainLog('controle ' + (slot + 1) + ' voltou'); }
      helperSend(['P', int(v[0], 0, 3), int(v[1], 0, 0xffff), int(v[2], -32768, 32767), int(v[3], -32768, 32767),
        int(v[4], -32768, 32767), int(v[5], -32768, 32767), int(v[6], 0, 255), int(v[7], 0, 255)].join(' '));
      break;
    }
    case 'px': {
      // O controle desligou sozinho (economia de bateria) ou o Bluetooth caiu. O controle virtual
      // do PC continua conectado, só com tudo solto: quando ele voltar, cai no mesmo lugar e o jogo
      // nem percebe. Só desliga de verdade quando a transmissão para.
      const i = int(m.i, 0, 3);
      helperSend(['P', i, 0, 0, 0, 0, 0, 0, 0].join(' '));
      padOffTimers[i] = true;
      mainLog('controle ' + (i + 1) + ' desligou na TV (o controle virtual continua no PC, esperando ele voltar)');
      break;
    }
    case 'off': for (let i = 0; i < 4; i++) { padOffTimers[i] = null; helperSend('X ' + i); } break;
    case 'mm': helperSend('M ' + int(m.dx, -500, 500) + ' ' + int(m.dy, -500, 500)); break;
    case 'mb': helperSend('B ' + (['l', 'r', 'm'].includes(m.b) ? m.b : 'l') + ' ' + (m.d ? 1 : 0)); break;
    case 'wh': helperSend('W ' + int(m.d, -1200, 1200)); break;
    case 'key': if (TECLAS.has(+m.vk)) helperSend('K ' + (+m.vk)); break;
  }
}

// ---------- janela e bandeja ----------
let blocker = null;
function setCasting(on, label) {
  if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-display-sleep');
  if (!on && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  if (tray) {
    tray.setToolTip(on ? 'ShareVision: transmitindo pra ' + label : 'ShareVision');
    tray.setContextMenu(trayMenu(on));
  }
}

function trayMenu(on) {
  return Menu.buildFromTemplate([
    { label: 'Abrir o ShareVision', click: showWin },
    { label: 'Parar a transmissão', enabled: !!on, click: () => send('cast:stop-request') },
    { type: 'separator' },
    { label: 'Sair', click: () => { quitting = true; app.quit(); } },
  ]);
}

function showWin() { if (!win) return; win.show(); if (win.isMinimized()) win.restore(); win.focus(); }

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 900, minHeight: 600, backgroundColor: '#0d0f14', show: false,
    title: 'ShareVision', icon: path.join(__dirname, 'src/icon256.png'), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, 'src/index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('close', e => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

// ---------- atualizações ----------
let updState = { state: 'parado' };
function setUpdate(s) { updState = { ...updState, ...s }; send('update', updState); }
function setupUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpdate({ state: 'procurando' }));
  autoUpdater.on('update-not-available', () => setUpdate({ state: 'em-dia' }));
  autoUpdater.on('update-available', i => setUpdate({ state: 'baixando', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', p => setUpdate({ state: 'baixando', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => setUpdate({ state: 'pronto', version: i.version }));
  autoUpdater.on('error', e => { setUpdate({ state: 'erro' }); console.warn('update', e.message); });
  const check = () => autoUpdater.checkForUpdates().catch(() => { });
  setTimeout(check, 5000);
  setInterval(check, 6 * 3600 * 1000);
}

// ---------- IPC ----------
ipcMain.handle('init', () => ({ cfg, version: app.getVersion(), platform: process.platform, pc: os.hostname(), update: updState, testNative: !!process.env.SV_TEST_NATIVE }));
ipcMain.handle('cfg:set', (e, patch) => { cfg = { ...cfg, ...patch }; saveCfg(); return cfg; });
ipcMain.handle('sources', () => listSources());
ipcMain.handle('tvs', () => { pushTvs(); find(); return true; });
ipcMain.handle('tv:add', (e, ip) => {
  ip = String(ip || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  if (!cfg.manualIps.includes(ip)) { cfg.manualIps.push(ip); saveCfg(); }
  find(); return true;
});
ipcMain.handle('tv:forget', (e, ip) => { cfg.manualIps = cfg.manualIps.filter(x => x !== ip); saveCfg(); return true; });
ipcMain.handle('cast:pick', (e, p) => { pick = { id: p.id, audio: p.audio }; return true; });
ipcMain.handle('sig:connect', (e, id) => connectTv(id));
ipcMain.on('sig:send', (e, m) => { if (sock) sock.write(JSON.stringify(m) + '\n'); });
ipcMain.on('sig:close', () => closeSock());
ipcMain.on('casting', (e, s) => setCasting(s.on, s.label));
ipcMain.handle('update:check', () => { if (autoUpdater && app.isPackaged) autoUpdater.checkForUpdates().catch(() => { }); return app.isPackaged; });
ipcMain.handle('update:install', () => { quitting = true; autoUpdater.quitAndInstall(false, true); });
ipcMain.on('open', (e, url) => shell.openExternal(url));
ipcMain.on('input', (e, m) => onInput(m));
ipcMain.handle('tv:update', (e, id) => updateTv(id));
ipcMain.handle('native:start', (e, o) => startNativo(o));
ipcMain.on('audio', (e, buf) => { if (nativo) nativo.sendAudio(Buffer.from(buf)); });
ipcMain.handle('native:stop', () => { if (nativo) nativo.stop(); return true; });
ipcMain.handle('helper', () => ({ status: helperStatus, installer: !!installerPath() }));
ipcMain.handle('helper:restart', () => { restartHelper(); return true; });
ipcMain.handle('vigem:install', async () => {
  const f = installerPath();
  if (!f) return false;
  const err = await shell.openPath(f); // o instalador pede permissão de administrador sozinho
  return !err;
});

// ---------- início ----------
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWin);
  app.whenReady().then(() => {
    loadCfg();
    setupCapture();
    createWindow();
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'src/tray.png')));
    tray.setToolTip('ShareVision');
    tray.setContextMenu(trayMenu(false));
    tray.on('click', showWin);
    startFinder();
    startHelper();
    setupUpdater();
  });
  app.on('before-quit', () => { quitting = true; if (nativo) nativo.stop(); closeSock(); if (helper) { try { helper.stdin.write('Q\n'); } catch { } setTimeout(() => helper && helper.kill(), 300); } });
  app.on('window-all-closed', () => { });
}
