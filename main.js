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
const { NativeStream, ensureFfmpeg } = require('./native');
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
let sock = null, sockTv = null, pendingSock = null;
let lastPong = 0;

function connectTv(id) {
  return new Promise((resolve, reject) => {
    const tv = tvs.get(id);
    if (!tv) return reject(new Error('Essa TV sumiu da rede.'));
    closeSock();
    const s = net.connect({ host: tv.ip, port: tv.port });
    pendingSock = s;
    s.setNoDelay(true);
    let buf = '', ok = false;
    const t = setTimeout(() => { if (!ok) { s.destroy(); reject(new Error('A TV não respondeu.')); } }, 4000);
    s.on('connect', () => {
      if (pendingSock !== s) return s.destroy();
      pendingSock = null;
      ok = true; clearTimeout(t); sock = s; sockTv = id;
      lastPong = Date.now();
      cfg.lastTv = id; saveCfg();
      s.write(JSON.stringify({ t: 'hello', pc: os.hostname(), ver: app.getVersion(), tvIp: tv.ip, pauseResume: true }) + '\n');
      resolve({ name: tv.name, ip: tv.ip });
    });
    s.on('data', d => {
      if (sock !== s) return;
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
    s.on('close', () => {
      clearTimeout(t);
      if (pendingSock === s) pendingSock = null;
      if (!ok) reject(new Error('A conexão com a TV foi encerrada.'));
      if (sock === s) { sock = null; sockTv = null; send('sig:closed'); }
    });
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
const ENTRADA = new Set(['p', 'px', 'mm', 'mb', 'wh', 'hw', 'key']);
function fromTv(m) {
  if (ENTRADA.has(m.t)) { onInput(m); if (m.t !== 'px') return; }
  if (m.t === 'nst') { if (nativo) nativo.tvStats(m); return; }
  if (m.t === 'pong') { lastPong = Date.now(); if (nativo && m.ts) nativo.setRtt(lastPong - m.ts); return; }
  send('sig', m);
}
setInterval(() => {
  if (!sock) return;
  const now = Date.now();
  if (now - lastPong >= 10000) {
    mainLog('a TV ficou 10 segundos sem responder');
    sock.destroy();
    return;
  }
  sock.write(JSON.stringify({ t: 'ping', ts: now }) + '\n');
}, 1000);

// ---------- Modo Jogo nativo ----------
let nativo = null;
const NQ = {
  jogo: { fps: 60, br: 20e6, h: 1080 },
  fluido: { fps: 60, br: 15e6, h: 1080 },
  nitido: { fps: 30, br: 20e6, h: 1440 },
  leve: { fps: 30, br: 6e6, h: 720 },
  maximo: { fps: 60, br: 35e6, h: 2160 },
};
// Andamento da preparação do FFmpeg: vai pra janela e pra TV (que mostra uma tela de carregamento).
function avisarPreparo(p) {
  send('prep', p);
  if (sock) { try { sock.write(JSON.stringify({ t: 'prep', ...p }) + '\n'); } catch { } }
}
// Na primeira vez que o app abre, já baixa o FFmpeg em segundo plano: quando a pessoa clicar em
// Transmitir, ele (quase sempre) já está pronto.
function prepararFfmpeg() {
  if (process.platform !== 'win32') return;
  ensureFfmpeg(app.getPath('userData'), p => avisarPreparo({ etapa: p.s, p: p.p, mb: p.mb }))
    .then(() => avisarPreparo({ etapa: 'pronto' }))
    .catch(e => { avisarPreparo({ etapa: 'erro', m: e.message }); setTimeout(prepararFfmpeg, 60000); });
}

function getNativo() {
  if (nativo) return nativo;
  nativo = new NativeStream(app.getPath('userData'));
  nativo.on('state', st => {
    if (st.s === 'ffmpeg') avisarPreparo({ etapa: st.etapa, p: st.p, mb: st.mb });
    send('native', { kind: 'state', ...st });
  });
  nativo.on('stats', st => send('native', { kind: 'stats', ...st }));
  nativo.on('log', m => send('native', { kind: 'log', m }));
  setInterval(semEconomia, 4000);
  return nativo;
}
// Com a janela minimizada o Windows 11 põe o app em "modo econômico" (EcoQoS e timer impreciso):
// o som chega aos trancos na TV e o vídeo piora. Enquanto transmite, pede pro Windows não fazer isso
// com nenhum processo do ShareVision nem com o FFmpeg (que ainda ganha prioridade um pouco mais alta).
let pidsEco = '', ecoAvisado = false;
function semEconomia() {
  if (process.platform !== 'win32' || !helper || !nativo || !nativo.active) { pidsEco = ''; return; }
  const app_ = app.getAppMetrics().map(m => m.pid).filter(Boolean);
  const ff = nativo.ff && nativo.ff.pid ? [nativo.ff.pid] : [];
  const chave = app_.join(',') + '|' + ff.join(',');
  if (chave === pidsEco) return;
  pidsEco = chave;
  helperAsk('PT ' + [process.pid, ...app_].join(' '), /^PTOK/).then(r => {
    if (!ecoAvisado && r) { ecoAvisado = true; send('native', { kind: 'log', m: 'modo econômico do Windows desligado pro ShareVision (' + String(r[0]).slice(5) + ' processos)' }); }
  }).catch(() => {});
  if (ff.length) helperSend('PA ' + ff.join(' '));
}
// Telas como a placa de vídeo vê: [{a, o, nome, x, y, x2, y2}]
async function telasDxgi() {
  const r = await helperAsk('D', /^OEND/);
  return (r || []).filter(l => l.startsWith('OUT ')).map(l => {
    const p = l.split(' ');
    return { a: +p[1], o: +p[2], nome: p[3], x: +p[4], y: +p[5], x2: +p[6], y2: +p[7] };
  });
}

// ---------- monitor virtual (modo "segundo monitor") ----------
const VDD_PIPE = '\\\\.\\pipe\\MTTVirtualDisplayPipe';
function vddPipe(cmd, espera = 1200) {
  return new Promise(resolve => {
    let out = Buffer.alloc(0), ok = false;
    const c = net.connect(VDD_PIPE);
    const fim = () => { try { c.destroy(); } catch { } resolve(ok ? out : null); };
    c.on('connect', () => { ok = true; c.write(Buffer.from(cmd, 'utf16le')); setTimeout(fim, espera); });
    c.on('data', d => { out = Buffer.concat([out, d]); });
    c.on('error', () => fim());
  });
}
async function vddVivo() {
  const r = await vddPipe('PING', 800);
  if (!r) return false;
  return r.toString('utf8').includes('PONG') || r.toString('utf16le').includes('PONG');
}
async function vddTela() {
  const r = await helperAsk('VS', /^VDD /);
  const l = (r || [])[0];
  if (!l || l === 'VDD nenhum') return null;
  const p = l.split(' ');
  return { nome: p[1], ligada: p[2] === '1', w: +p[3], h: +p[4], x: +p[5], y: +p[6] };
}
async function vddInfo() {
  if (process.platform !== 'win32') return { ok: false, motivo: 'so-windows' };
  const tela = await vddTela();
  const vivo = await vddVivo();
  return { ok: !!tela || vivo, instalado: !!tela || vivo, tela, vivo };
}
// Se o app fechou (ou travou) com a tela virtual ligada, desliga quando abrir de novo.
async function desligarTelaVirtualEsquecida() {
  if (!cfg.vddLigada || nativo && nativo.active) return;
  const nome = cfg.vddLigada; cfg.vddLigada = null; saveCfg();
  await helperAsk('VX ' + nome, /^V(OK|ERR)/);
}
async function ligarTelaVirtual(w, h) {
  let tela = await vddTela();
  if (!tela) {
    // Driver instalado mas sem monitor: pede um.
    if (!(await vddVivo())) throw new Error('o monitor virtual não está instalado (botão "Instalar monitor virtual")');
    await vddPipe('SETDISPLAYCOUNT 1', 300);
    for (let i = 0; i < 10 && !tela; i++) { await new Promise(r => setTimeout(r, 800)); tela = await vddTela(); }
    if (!tela) throw new Error('o driver não criou o monitor virtual');
  }
  const r = (await helperAsk(`VA ${tela.nome} ${w} ${h} 60`, /^V(OK|ERR)/, 8000) || [])[0] || 'VERR sem resposta';
  if (!r.startsWith('VOK')) throw new Error('o Windows não ligou o monitor virtual (' + r + ')');
  cfg.vddLigada = tela.nome; saveCfg();
  return tela.nome;
}
async function desligarTelaVirtual() {
  if (!cfg.vddLigada) return;
  const nome = cfg.vddLigada; cfg.vddLigada = null; saveCfg();
  await helperAsk('VX ' + nome, /^V(OK|ERR)/);
}

// Instala o driver: baixa o pacote oficial e roda o instalador como administrador.
let vddInstalando = false;
async function instalarVdd() {
  if (vddInstalando) return;
  vddInstalando = true;
  const avisar = (etapa, m) => send('vdd', { etapa, m });
  try {
    avisar('baixando');
    const rel = await (await fetch('https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest', { headers: { 'User-Agent': 'ShareVision' } })).json();
    const arm = process.arch === 'arm64';
    const a = (rel.assets || []).find(x => new RegExp((arm ? 'arm64' : 'x64') + '.*driver.*only.*\\.zip$', 'i').test(x.name));
    if (!a) throw new Error('não achei o pacote do driver nas Releases do projeto');
    const dir = path.join(app.getPath('userData'), 'vdd');
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'driver.zip');
    const res = await fetch(a.browser_download_url, { headers: { 'User-Agent': 'ShareVision' } });
    if (!res.ok) throw new Error('download falhou (' + res.status + ')');
    fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    // O PowerShell não lê de dentro do app empacotado: copia o instalador e a configuração pra fora.
    const ps1 = path.join(dir, 'instalar.ps1'), xml = path.join(dir, 'vdd_settings.xml'), log = path.join(dir, 'instalar.log');
    fs.writeFileSync(ps1, '\ufeff' + fs.readFileSync(path.join(__dirname, 'src/vdd/instalar.ps1'), 'utf8'));
    fs.writeFileSync(xml, fs.readFileSync(path.join(__dirname, 'src/vdd/vdd_settings.xml')));
    try { fs.unlinkSync(log); } catch { }
    avisar('instalando');
    const q = s => "'" + s.replace(/'/g, "''") + "'";
    const cmd = `$p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',${q(ps1)},'-Zip',${q(zip)},'-Xml',${q(xml)},'-Log',${q(log)}); exit $p.ExitCode`;
    const code = await new Promise(r => { const ch = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true }); ch.on('exit', r); ch.on('error', () => r(-1)); });
    const relato = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').replace(/^\ufeff/, '').trim().split(/\r?\n/) : [];
    relato.forEach(l => mainLog('instalar monitor virtual: ' + l));
    if (code !== 0 || !relato.some(l => l.startsWith('FIM OK'))) {
      const err = (relato.find(l => l.startsWith('FIM ERRO')) || '').replace('FIM ERRO ', '') || (code === 1 && !relato.length ? 'a permissão de administrador foi negada' : 'código ' + code);
      throw new Error(err);
    }
    // Espera o driver subir.
    for (let i = 0; i < 15; i++) { if (await vddVivo() || await vddTela()) break; await new Promise(r => setTimeout(r, 1000)); }
    const tela = await vddTela();
    // Recém-instalado, o Windows liga o monitor virtual sozinho: desliga até a hora de transmitir.
    if (tela && tela.ligada) await helperAsk('VX ' + tela.nome, /^V(OK|ERR)/);
    avisar('pronto');
  } catch (e) {
    avisar('erro', e.message);
  } finally { vddInstalando = false; }
}

let nativeRequest = 0;
let nativeQueue = Promise.resolve();

function queueNative(work) {
  const result = nativeQueue.then(work);
  nativeQueue = result.catch(() => {});
  return result;
}

async function startNativo(o, request, control) {
  if (request !== nativeRequest || !control || sock !== control) return;
  const tv = tvs.get(sockTv);
  if (!tv) throw new Error('sem conexão com a TV');
  const q = { ...(NQ[o.quality] || NQ.jogo) };
  const lista = await telasDxgi();
  let idx = 0, adapter = 0, screenH;
  if (o.modo === 'estender') {
    // Segundo monitor: liga a tela virtual no tamanho da TV (16:9) e transmite ela.
    const h = Math.min(q.h, 2160), w = Math.round(h * 16 / 9);
    const nome = await ligarTelaVirtual(w, h);
    let t = null;
    for (let i = 0; i < 8 && !t; i++) { await new Promise(r => setTimeout(r, 500)); t = (await telasDxgi()).find(x => x.nome === nome); }
    if (!t) throw new Error('a placa de vídeo não mostrou o monitor virtual');
    idx = t.o; adapter = t.a; screenH = t.y2 - t.y;
  } else {
    await desligarTelaVirtual();
    // Espelhar: acha a tela escolhida pela posição dela na área de trabalho.
    const telas = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
    const src = telas.find(t => t.id === o.sourceId) || telas[0];
    const disp = screen.getAllDisplays().find(d => src && String(d.id) === String(src.display_id)) || screen.getPrimaryDisplay();
    screenH = Math.round(disp.size.height * disp.scaleFactor);
    const pt = screen.dipToScreenPoint ? screen.dipToScreenPoint({ x: disp.bounds.x, y: disp.bounds.y }) : { x: disp.bounds.x, y: disp.bounds.y };
    const t = lista.find(x => Math.abs(x.x - pt.x) <= 2 && Math.abs(x.y - pt.y) <= 2);
    if (t) { idx = t.o; adapter = t.a; screenH = t.y2 - t.y; }
    else idx = Math.max(0, telas.findIndex(x => x.id === (src && src.id)));
  }
  q.h = Math.min(q.h, screenH, Math.min(tv.w || 9999, tv.h || 9999));
  const teste = process.env.SV_TEST_NATIVE ? { ffmpeg: 'ffmpeg', only: ['x264'], input: ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60'] } : {};
  if (request !== nativeRequest || sock !== control) return;
  await getNativo().start({ ip: tv.ip, idx, adapter, q, screenH, ...teste });
  return { idx, adapter, screenH, modo: o.modo || 'espelhar' };
}

function closeSock() {
  if (pendingSock) { pendingSock.destroy(); pendingSock = null; }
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
  h.stdout.setEncoding('utf8');
  h.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (helperQ && /^(OUT |OEND|VDD |VOK|VERR)/.test(l)) { helperQ.linhas.push(l); if (helperQ.fim.test(l)) helperQ.done(); continue; }
      if (l.startsWith('READY ')) { helperStatus = l.slice(6); pushHelper(); desligarTelaVirtualEsquecida(); }
      else if (l.startsWith('PAD+ ')) mainLog('controle virtual ' + (+l.slice(5) + 1) + ' ligado no Windows');
      else if (l.startsWith('PADINPUT ')) mainLog('controle virtual ' + (+l.slice(9) + 1) + ': primeiro comando enviado ao Windows');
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

// Pergunta algo pro ajudante e espera as linhas da resposta (uma pergunta por vez).
let helperQ = null, helperFila = Promise.resolve();
function helperAsk(cmd, fim, timeout = 5000) {
  const run = () => new Promise(resolve => {
    if (!helper) return resolve(null);
    const linhas = [];
    const t = setTimeout(() => { helperQ = null; resolve(null); }, timeout);
    helperQ = { fim, linhas, done: () => { clearTimeout(t); helperQ = null; resolve(linhas); } };
    helperSend(cmd);
  });
  helperFila = helperFila.then(run, run);
  return helperFila;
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
    case 'hw': helperSend('H ' + int(m.d, -1200, 1200)); break;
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
  win.once('ready-to-show', () => { if (!lerLink(process.argv)) win.show(); });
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
ipcMain.handle('native:start', (e, o) => {
  const request = ++nativeRequest, control = sock;
  return queueNative(() => startNativo(o, request, control));
});
ipcMain.on('audio', (e, buf) => { if (nativo) nativo.sendAudio(Buffer.from(buf)); });
// Canal direto da linha de áudio (não depende da janela estar aberta).
let audioPort = null;
ipcMain.on('audio-port', e => {
  const p = e.ports && e.ports[0];
  if (!p) return;
  if (audioPort) { try { audioPort.close(); } catch { } }
  audioPort = p;
  p.on('message', ev => {
    const d = ev.data;
    if (!nativo || !d) return;
    // Chega como Int16Array: pega os bytes dela (Buffer.from(array) cortaria cada número num byte só).
    nativo.sendAudio(ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(d));
  });
  p.start();
});
ipcMain.handle('native:stop', () => {
  ++nativeRequest;
  if (nativo) nativo.stop();
  return queueNative(async () => { await desligarTelaVirtual(); return true; });
});
ipcMain.handle('vdd:info', () => vddInfo());
ipcMain.handle('vdd:install', () => { instalarVdd(); return true; });
ipcMain.handle('helper', () => ({ status: helperStatus, installer: !!installerPath() }));
ipcMain.handle('helper:restart', () => { restartHelper(); return true; });
ipcMain.handle('vigem:install', async () => {
  const f = installerPath();
  if (!f) return false;
  const err = await shell.openPath(f); // o instalador pede permissão de administrador sozinho
  return !err;
});

// ---------- links sharevision:// (DeckFriend, atalhos, scripts) ----------
// sharevision://alternar  sharevision://transmitir  sharevision://parar  (opcional: ?tv=Nome da TV)
function lerLink(argv) {
  const url = (argv || []).find(a => /^sharevision:\/\//i.test(a));
  if (!url) return null;
  try {
    const u = new URL(url);
    const acao = (u.hostname || u.pathname.replace(/\//g, '')).toLowerCase();
    if (!['alternar', 'transmitir', 'parar', 'abrir'].includes(acao)) return null;
    return { acao, tv: u.searchParams.get('tv') || null };
  } catch { return null; }
}
let linkPendente = null;
function executarLink(cmd) {
  if (!cmd) return;
  if (cmd.acao === 'abrir') { showWin(); return; }
  // Qual TV: a pedida pelo nome, senão a última usada, senão a única da rede.
  const lista = [...tvs.values()];
  const tv = (cmd.tv && lista.find(t => t.name.toLowerCase() === cmd.tv.toLowerCase()))
    || lista.find(t => t.id === cfg.lastTv) || (lista.length === 1 ? lista[0] : null);
  if (!win || win.webContents.isLoading() || (!tv && cmd.acao !== 'parar' && Date.now() - inicio < 8000)) {
    // App acabou de abrir: espera a janela e as TVs aparecerem.
    linkPendente = cmd;
    setTimeout(() => { if (linkPendente === cmd) { linkPendente = null; executarLink(cmd); } }, 800);
    return;
  }
  send('link', { acao: cmd.acao, tvId: tv ? tv.id : null, tvNome: cmd.tv });
}
const inicio = Date.now();

// ---------- início ----------
if (!app.requestSingleInstanceLock()) app.quit();
else {
  // Abre o ShareVision pra links sharevision:// (o Windows chama o .exe com o link).
  if (app.isPackaged) app.setAsDefaultProtocolClient('sharevision');
  else app.setAsDefaultProtocolClient('sharevision', process.execPath, [path.resolve(process.argv[1] || '.')]);
  app.on('second-instance', (e, argv) => { const cmd = lerLink(argv); if (cmd) executarLink(cmd); else showWin(); });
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
    setTimeout(prepararFfmpeg, 3000);
    // Aberto por um link (ex.: botão do DeckFriend com o app fechado)?
    const cmd = lerLink(process.argv);
    if (cmd) executarLink(cmd);
  });
  app.on('before-quit', () => { quitting = true; if (nativo) nativo.stop(); if (cfg.vddLigada) { const n = cfg.vddLigada; cfg.vddLigada = null; saveCfg(); helperSend('VX ' + n); } closeSock(); if (helper) { try { helper.stdin.write('Q\n'); } catch { } setTimeout(() => helper && helper.kill(), 300); } });
  app.on('window-all-closed', () => { });
}
