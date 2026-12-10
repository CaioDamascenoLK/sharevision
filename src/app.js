// Tela do ShareVision no PC.
const $ = s => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let cfg = {}, platform = 'win32', appVersion = '0.0.0';
const QUALIDADES = {
  jogo: { nome: 'Jogo', desc: '1080p a 60 fps, 20 Mbps. O menor atraso.' },
  fluido: { nome: 'Fluido', desc: '1080p a 60 fps, 15 Mbps. Pra Wi-Fi mais ou menos.' },
  nitido: { nome: 'Nítido', desc: 'Até 1440p a 30 fps, 20 Mbps. Texto e código lisinhos.' },
  leve: { nome: 'Leve', desc: '720p a 30 fps, 6 Mbps. Wi-Fi fraco ou 2.4 GHz.' },
  maximo: { nome: 'Máximo', desc: 'Até 4K a 60 fps, 35 Mbps. Pede rede muito boa.' },
};
const tvUpd = {}; // id -> { s, p, m }
const verParts = v => String(v || '0').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
function maisNova(a, b) { const x = verParts(a), y = verParts(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }
const UPD_PC = {
  procurando: () => 'Procurando a versão nova…',
  baixando: u => 'A TV está baixando… ' + (u.p || 0) + '%',
  instalando: () => 'Instalando na TV…',
  confirme: () => 'Confirme a atualização na TV (OK no controle)',
  permissao: () => 'Na TV: libere "instalar apps desconhecidos" pro ShareVision e volte pro app',
  reiniciando: () => 'Atualizada! O app da TV está reiniciando…',
  'em-dia': () => 'A TV já está na versão mais nova',
  antiga: () => 'O app desta TV é antigo demais pra atualizar pelo PC. Atualize uma última vez pelo Downloader; depois disso é por aqui.',
  erro: u => 'Não deu pra atualizar: ' + (u.m || 'erro'),
};
let tvs = [];
let sources = [], selSrc = null;
// A sessão mantém a conexão de controle enquanto a TV está pausada.
let cast = null;
let retryTimer = null;
let helperInfo = { status: 'iniciando', installer: false }, tvPads = {}, recheckTimer = null;

function toast(msg, ms = 3500) {
  const t = el('div', 'toast', esc(msg));
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

// ---------- status ----------
function setStatus() {
  const s = $('#status');
  s.className = 'pill';
  let txt;
  if (cast && cast.phase === 'ao-vivo') { s.classList.add('live'); txt = 'Transmitindo pra ' + cast.tv.name; }
  else if (cast && cast.phase === 'pausada') { s.classList.add('warn'); txt = 'Pausada na TV · ' + cast.tv.name; }
  else if (cast && cast.phase === 'reconectando') { s.classList.add('warn'); txt = 'Reconectando com ' + cast.tv.name + '…'; }
  else if (cast) { s.classList.add('warn'); txt = 'Conectando com ' + cast.tv.name + '…'; }
  else if (tvs.length) { s.classList.add('ok'); txt = tvs.length === 1 ? '1 TV encontrada' : tvs.length + ' TVs encontradas'; }
  else txt = 'Procurando TVs…';
  s.querySelector('span').textContent = txt;
  $('#stop').classList.toggle('hidden', !cast);
}

// ---------- TVs ----------
function renderTvs() {
  const box = $('#tvs');
  box.innerHTML = '';
  $('#noTv').classList.toggle('hidden', tvs.length > 0);
  for (const tv of tvs) {
    const on = cast && cast.tv.id === tv.id;
    const d = el('div', 'tv' + (on ? ' on' : ''));
    const sub = [tv.ip, tv.w && tv.h ? Math.max(tv.w, tv.h) + '×' + Math.min(tv.w, tv.h) : null, 'app ' + tv.ver].filter(Boolean).join(' · ');
    d.innerHTML = `<div class="ic"></div><div class="info"><div class="name">${esc(tv.name)}</div><div class="sub">${esc(sub)}${tv.busy && !on ? ' · ocupada' : ''}</div></div>`;
    // TV com app antigo (de antes do som nativo): precisa atualizar pra transmitir.
    if (maisNova('0.4.0', tv.ver)) {
      d.querySelector('.info').appendChild(el('div', 'upd-line bad', 'Atualize o app desta TV pra transmitir (precisa da 0.4.0).'));
    }
    // App da TV mais velho que o do PC: oferece atualizar dali mesmo.
    const u = tvUpd[tv.id];
    if (u || (maisNova(appVersion, tv.ver) && !on)) {
      const info = d.querySelector('.info');
      if (u && UPD_PC[u.s]) info.appendChild(el('div', 'upd-line' + (u.s === 'erro' || u.s === 'antiga' ? ' bad' : ''), esc(UPD_PC[u.s](u))));
      const ocupado = u && !['erro', 'antiga', 'em-dia', 'reiniciando'].includes(u.s);
      if (maisNova(appVersion, tv.ver) && !ocupado && !on) {
        const ub = el('button', 'small upd-btn', 'Atualizar a TV (' + esc(tv.ver) + ' → ' + esc(appVersion) + ')');
        ub.onclick = () => { tvUpd[tv.id] = { s: 'procurando' }; renderTvs(); sv.updateTv(tv.id); };
        info.appendChild(ub);
      }
    }
    const b = el('button', on ? 'danger' : 'primary', on ? 'Parar' : 'Transmitir');
    b.onclick = () => on ? stopCast() : castTo(tv);
    d.appendChild(b);
    box.appendChild(d);
  }
  const ml = $('#manualList');
  ml.innerHTML = '';
  for (const ip of cfg.manualIps || []) {
    const c = el('span', 'chip', esc(ip));
    const x = el('button', null, '×'); x.title = 'Esquecer';
    x.onclick = async () => { await sv.forgetTv(ip); cfg.manualIps = cfg.manualIps.filter(i => i !== ip); renderTvs(); };
    c.appendChild(x); ml.appendChild(c);
  }
  setStatus();
}

// ---------- fontes ----------
async function loadSources() {
  try { sources = await sv.sources(); } catch (e) { sources = []; }
  if (!selSrc || !sources.some(s => s.id === selSrc)) selSrc = (sources.find(s => s.screen) || sources[0] || {}).id || null;
  renderSources();
}

function renderSources() {
  const box = $('#sources');
  box.innerHTML = '';
  const list = sources.filter(s => s.screen);
  if (!list.length) box.appendChild(el('p', 'hint', 'Nenhuma tela encontrada.'));
  list.forEach((s, i) => {
    const b = el('button', 'src' + (s.id === selSrc ? ' on' : ''));
    const nome = s.screen ? (list.length > 1 ? 'Tela ' + (i + 1) : 'Tela inteira') : s.name;
    b.innerHTML = `<div class="th" style="background-image:url('${s.thumb || ''}')"></div><div class="nm">${s.icon ? `<img src="${s.icon}">` : ''}<span>${esc(nome)}</span></div>`;
    b.title = s.name;
    b.onclick = () => chooseSource(s.id);
    box.appendChild(b);
  });
}

async function chooseSource(id) {
  if (id === selSrc) return;
  selSrc = id;
  renderSources();
  if (cast?.phase === 'ao-vivo') ligarNativo().catch(erroVideo);
}

// ---------- som ----------
// O som do Windows chega pelo getDisplayMedia ("só na TV" deixa o PC mudo), passa por um
// AudioWorklet que corta em pedaços de 10 ms de PCM cru, e vai pra TV por uma conexão própria.
let audioCtx = null, audioStream = null, audioRequest = 0;
async function ligarSom() {
  desligarSom();
  const request = audioRequest;
  if (cfg.audio === 'off' || platform !== 'win32') return;
  try {
    await sv.pick({ id: selSrc, audio: cfg.audio });
    const st = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1, width: 64, height: 64 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000 },
    });
    if (request !== audioRequest) { st.getTracks().forEach(t => t.stop()); return; }
    st.getVideoTracks().forEach(t => t.stop()); // a imagem vai pelo FFmpeg
    if (!st.getAudioTracks().length) { registro('som: o Windows não entregou o áudio'); return; }
    audioStream = st;
    audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await audioCtx.audioWorklet.addModule('audio-worklet.js');
    if (request !== audioRequest) return;
    const src = audioCtx.createMediaStreamSource(st);
    const node = new AudioWorkletNode(audioCtx, 'sv-pcm', { channelCount: 2, channelCountMode: 'explicit' });
    node.port.onmessage = e => sv.audio(e.data);
    // Canal direto da linha de áudio pro processo principal (ver audio-worklet.js).
    const ch = new MessageChannel();
    node.port.postMessage({ porta: ch.port2 }, [ch.port2]);
    window.postMessage('sv-audio-port', '*', [ch.port1]);
    const mudo = audioCtx.createGain(); mudo.gain.value = 0; // o worklet precisa estar ligado na saída pra rodar
    src.connect(node); node.connect(mudo); mudo.connect(audioCtx.destination);
    registro('som: capturando (' + (cfg.audio === 'tv' ? 'só na TV' : 'no PC e na TV') + ')');
  } catch (e) { registro('som: ' + e.message); }
}
function desligarSom() {
  ++audioRequest;
  if (audioStream) { audioStream.getTracks().forEach(t => t.stop()); audioStream = null; }
  if (audioCtx) { try { audioCtx.close(); } catch { } audioCtx = null; }
}

// ---------- prévia ----------
function previaTexto(t) {
  $('#preview').removeAttribute('src');
  $('#previewOff').classList.remove('hidden');
  $('#previewOff').textContent = t;
}

// ---------- transmitir ----------
// Imagem: FFmpeg + encoder da placa de vídeo -> decodificador nativo da TV.
// Som: PCM cru -> AudioTrack de baixa latência na TV. Controle e mouse: conexão de controle.
async function ligarNativo() {
  const c = cast;
  if (!c || !c.linked || c.phase === 'pausada') return;
  const r = await sv.nativeStart({ sourceId: selSrc, quality: cfg.quality, modo: cfg.modo || 'espelhar' });
  if (r && cast === c && c.phase !== 'pausada') registro((r.modo === 'estender' ? 'segundo monitor' : 'tela ' + (r.idx + 1)) + ' (' + r.screenH + 'p, placa ' + r.adapter + ', saída ' + r.idx + '), qualidade ' + cfg.quality);
}

function erroVideo(e) {
  registro('vídeo: ' + e.message);
  toast(e.message);
}

async function castTo(tv) {
  if (cast) await stopCast();
  tv = tvs.find(t => t.id === tv.id) || tv; // dados mais novos da TV (versão, tamanho)
  if (platform !== 'win32') { toast('O ShareVision transmite só a partir do Windows.'); return; }
  if (maisNova('0.4.0', tv.ver)) { toast('Atualize o app desta TV primeiro (botão "Atualizar a TV" no card dela).'); return; }
  if (!selSrc && (cfg.modo || 'espelhar') === 'espelhar') { toast('Escolha uma tela primeiro.'); return; }
  const c = cast = { tv, phase: 'conectando', linked: false, connecting: false };
  registro('transmitindo pra ' + tv.name + ' (' + tv.ip + ')');
  renderTvs();
  previaTexto('Conectando…');
  try {
    await conectar(c);
  } catch (e) {
    if (cast !== c || c.phase !== 'conectando') return;
    toast(e.message || String(e));
    await stopCast();
  }
}

// Conexão de controle com a TV (comandos, controle, mouse), depois imagem e som.
async function conectar(c) {
  c.connecting = true;
  try {
    if (!c.linked) {
      await sv.connect(c.tv.id);
      if (cast !== c) return;
      c.linked = true;
    }
    if (c.phase === 'pausada') return;
    await ligarNativo();
    if (cast === c && c.linked && c.phase !== 'pausada' && !audioCtx) ligarSom();
  } finally {
    c.connecting = false;
  }
}

function agendarReconexao(c, atraso = 2500) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    if (cast !== c || c.phase !== 'reconectando') return;
    if (c.connecting) { agendarReconexao(c); return; }
    if (!c.linked) {
      const tv = tvs.find(t => t.id === c.tv.id);
      if (!tv) { agendarReconexao(c); return; }
      c.tv = tv;
    }
    try {
      await conectar(c);
    } catch (e) {
      if (cast !== c || c.phase !== 'reconectando') return;
      registro('reconectar: ' + e.message);
      agendarReconexao(c);
    }
  }, atraso);
}

function pausarMidia() {
  desligarSom();
  sv.input({ t: 'off' });
  sv.nativeStop().catch(erroVideo);
  sv.casting({ on: false });
}

function perdeu() {
  const c = cast;
  if (!c) return;
  c.linked = false;
  if (!cfg.autoReconnect) { toast('A conexão com a TV caiu.'); stopCast(); return; }
  c.phase = 'reconectando';
  pausarMidia();
  renderTvs();
  agendarReconexao(c, 1200);
}

const LOGS = [];
function registro(m) {
  console.log('[sv]', m);
  LOGS.push(new Date().toTimeString().slice(0, 8) + '  ' + m);
  if (LOGS.length > 80) LOGS.shift();
  const box = $('#log');
  if (box) { box.textContent = LOGS.join('\n'); box.scrollTop = box.scrollHeight; }
}

async function stopCast() {
  clearTimeout(retryTimer);
  if (!cast) return;
  cast = null;
  registro('transmissão parada');
  desligarSom();
  sv.nativeStop().catch(erroVideo);
  sv.sigClose();
  sv.casting({ on: false });
  sv.input({ t: 'off' });
  tvPads = {}; renderPads();
  previaTexto('Nada sendo transmitido.');
  $('#stats').innerHTML = '';
  renderTvs();
}

async function reiniciarPeer() {
  if (cast?.phase !== 'ao-vivo') return;
  registro('nova qualidade: ' + cfg.quality);
  ligarNativo().catch(erroVideo);
}

// ---------- estatísticas ----------
function renderStatsNativo(s) {
  if (!cast) return;
  const tv = s.tv || {};
  const item = (k, v, big) => `<div class="stat${big ? ' big' : ''}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const lat = s.latency ? Math.round(s.latency) + ' <small>ms (estimado)</small>' : '<small>medindo…</small>';
  $('#stats').innerHTML =
    item('Atraso tela do PC → TV', lat, true) +
    item('Resolução', tv.w ? `${tv.w}×${tv.h}` : '…') +
    item('Quadros por segundo', `${Math.round(s.fps || 0)} <small>→ TV ${Math.round(tv.fps || 0)}</small>`) +
    item('Banda', (s.mbps || 0).toFixed(1) + ' <small>de ' + ((s.br || 0) / 1e6).toFixed(0) + ' Mbps</small>') +
    item('Codec', `H264 <small>PC: ${esc(s.enc || '…')}</small>`) +
    item('Decodificação na TV', tv.dec != null ? tv.dec.toFixed(1) + ' <small>ms · chip</small>' : '…') +
    item('Rede (ida e volta)', s.rtt != null ? Math.round(s.rtt) + ' <small>ms</small>' : '…') +
    (s.queue > 100000 ? `<div class="stat big"><div class="k">Aviso</div><div class="v" style="font-size:14px">rede no limite (${Math.round(s.queue / 1000)} KB esperando)</div></div>` : '');
}

// ---------- configurações ----------
function renderQuality() {
  const box = $('#quality');
  box.innerHTML = '';
  for (const [k, q] of Object.entries(QUALIDADES)) {
    const b = el('button', k === cfg.quality ? 'on' : '', q.nome);
    b.onclick = async () => { cfg = await sv.setCfg({ quality: k }); renderQuality(); reiniciarPeer(); };
    box.appendChild(b);
  }
  $('#qualityDesc').textContent = (QUALIDADES[cfg.quality] || QUALIDADES.fluido).desc;
}

const AUDIO_DESC = {
  tv: 'O som sai só na TV. O PC fica mudo enquanto transmite.',
  both: 'O som sai no PC e na TV ao mesmo tempo.',
  off: 'Só a imagem.',
};
function renderAudio() {
  document.querySelectorAll('#audio button').forEach(b => {
    b.classList.toggle('on', b.dataset.v === cfg.audio);
    b.onclick = async () => {
      cfg = await sv.setCfg({ audio: b.dataset.v }); renderAudio();
      if (cast?.linked && cast.phase !== 'pausada') ligarSom();
    };
  });
  $('#audioDesc').textContent = platform === 'win32' ? AUDIO_DESC[cfg.audio] : 'O som do PC só pode ser capturado no Windows.';
}

function renderUpdate(u) {
  const box = $('#update');
  box.innerHTML = '';
  if (!u || u.state === 'parado' || u.state === 'em-dia' || u.state === 'procurando' || u.state === 'erro') { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (u.state === 'baixando') box.textContent = `Baixando a versão ${u.version || ''}… ${u.percent || 0}%`;
  if (u.state === 'pronto') {
    box.appendChild(el('span', null, 'Versão ' + esc(u.version) + ' pronta.'));
    const b = el('button', 'primary small', 'Reiniciar e atualizar');
    b.onclick = () => sv.installUpdate();
    box.appendChild(b);
  }
}

// ---------- espelhar ou segundo monitor ----------
let vddEstado = null;
function renderModo() {
  const m = cfg.modo || 'espelhar';
  document.querySelectorAll('#modo button').forEach(b => {
    b.classList.toggle('on', b.dataset.v === m);
    b.onclick = async () => {
      if (b.dataset.v === m) return;
      cfg = await sv.setCfg({ modo: b.dataset.v }); renderModo();
      if (cast?.phase === 'ao-vivo') ligarNativo().catch(erroVideo);
    };
  });
  $('#sources').classList.toggle('hidden', m !== 'espelhar');
  $('#vddBox').classList.toggle('hidden', m !== 'estender');
  if (m === 'estender') checarVdd();
}
async function checarVdd() {
  try { vddEstado = await sv.vddInfo(); } catch { vddEstado = null; }
  renderVdd();
}
function renderVdd(ev) {
  const txt = $('#vddTxt'), acoes = $('#vddAcoes');
  txt.className = ''; acoes.innerHTML = '';
  if (ev && ev.etapa === 'baixando') { txt.textContent = 'Baixando o monitor virtual…'; return; }
  if (ev && ev.etapa === 'instalando') { txt.textContent = 'Instalando… aceite a pergunta de administrador do Windows.'; return; }
  if (ev && ev.etapa === 'erro') { txt.className = 'bad'; txt.textContent = 'Não deu pra instalar: ' + ev.m; }
  const e = vddEstado || {};
  if (platform !== 'win32') { txt.textContent = 'O segundo monitor só existe no Windows.'; return; }
  if (e.instalado) {
    if (!ev || ev.etapa !== 'erro') { txt.className = 'ok'; txt.textContent = 'Monitor virtual pronto. É só transmitir.'; }
    return;
  }
  if (!ev || ev.etapa !== 'erro') { txt.className = 'bad'; txt.textContent = 'Falta instalar o monitor virtual (uma vez só, pede administrador).'; }
  const b = el('button', 'primary small', 'Instalar monitor virtual');
  b.onclick = () => { renderVdd({ etapa: 'baixando' }); sv.vddInstall(); };
  acoes.appendChild(b);
  const l = el('button', 'ghost small', 'O que é isso?');
  l.onclick = () => sv.open('https://github.com/VirtualDrivers/Virtual-Display-Driver');
  acoes.appendChild(l);
}

// ---------- preparação do FFmpeg (só na primeira vez) ----------
function renderPrep(p) {
  const box = $('#prep');
  box.classList.remove('err');
  if (!p || p.etapa === 'pronto') { if (!box.classList.contains('hidden')) { $('#prepTxt').textContent = '· pronto!'; $('#prepBar').style.width = '100%'; setTimeout(() => box.classList.add('hidden'), 1500); } return; }
  box.classList.remove('hidden');
  if (p.etapa === 'baixando') {
    $('#prepTxt').textContent = '· baixando o FFmpeg (~' + (p.mb || 100) + ' MB). Só acontece na primeira vez. ' + (p.p || 0) + '%';
    $('#prepBar').style.width = (p.p || 0) + '%';
  } else if (p.etapa === 'extraindo') { $('#prepTxt').textContent = '· instalando…'; $('#prepBar').style.width = '100%'; }
  else if (p.etapa === 'erro') { box.classList.add('err'); $('#prepTxt').textContent = '· não deu pra baixar o FFmpeg (' + (p.m || 'erro') + '). Tento de novo em 1 minuto.'; }
  else { $('#prepTxt').textContent = '· procurando a versão certa…'; $('#prepBar').style.width = '2%'; }
}

// ---------- controles ----------
function renderHelper() {
  const box = $('#padStatus');
  const st = helperInfo.status || '';
  box.className = 'pad-status';
  box.innerHTML = '';
  const txt = el('span');
  if (st === 'ok') { box.classList.add('ok'); txt.textContent = 'Controle virtual pronto. Os controles da TV aparecem no PC como controle de Xbox.'; }
  else if (st.startsWith('sem-driver')) {
    box.classList.add('warn');
    txt.textContent = recheckTimer ? 'Instalando o driver… quando o instalador terminar, isto atualiza sozinho.' : 'Falta o driver de controle virtual (ViGEmBus). Instala uma vez só e pede permissão de administrador.';
  }
  else if (st === 'iniciando') txt.textContent = 'Preparando o controle virtual…';
  else if (st === 'so-windows') txt.textContent = 'Controle e mouse pela TV só funcionam no Windows.';
  else if (st === 'sem-dll') { box.classList.add('warn'); txt.textContent = 'O controle virtual não carregou. O mouse pelo controle remoto funciona mesmo assim.'; }
  else { box.classList.add('warn'); txt.textContent = 'O ajudante de controle parou (' + st + ').'; }
  box.prepend(el('i', 'dot'));
  box.appendChild(txt);
  if (st.startsWith('sem-driver') && helperInfo.installer && !recheckTimer) {
    const b = el('button', 'primary small', 'Instalar driver');
    b.onclick = async () => {
      if (!(await sv.installDriver())) { toast('Não achei o instalador do driver.'); return; }
      // Fica conferindo até o driver aparecer (até 3 minutos).
      let n = 0;
      recheckTimer = setInterval(() => {
        n++;
        if (helperInfo.status === 'ok' || n > 45) { clearInterval(recheckTimer); recheckTimer = null; renderHelper(); return; }
        sv.restartHelper();
      }, 4000);
      renderHelper();
    };
    box.appendChild(b);
  }
  if (st.startsWith('sem-driver') || st === 'caiu') {
    const r = el('button', 'small', 'Verificar de novo');
    r.onclick = () => sv.restartHelper();
    box.appendChild(r);
  }
}

function renderPads() {
  const box = $('#padList');
  box.innerHTML = '';
  for (const [i, name] of Object.entries(tvPads)) {
    box.appendChild(el('div', 'pad', `🎮 <b>Controle ${+i + 1}</b> <span>${esc(name)}</span>`));
  }
}

// ---------- início ----------
(async () => {
  const i = await sv.init();
  cfg = i.cfg; platform = i.testNative ? 'win32' : i.platform; appVersion = i.version;
  $('#ver').textContent = 'ShareVision ' + i.version;
  $('#repo').onclick = e => { e.preventDefault(); sv.open('https://github.com/CaioDamascenoLK/sharevision'); };
  renderQuality(); renderAudio(); renderUpdate(i.update); renderModo();
  $('#rumble').checked = cfg.rumble !== false;
  $('#rumble').onchange = async e => { cfg = await sv.setCfg({ rumble: e.target.checked }); };
  $('#autoReconnect').checked = cfg.autoReconnect;
  $('#autoReconnect').onchange = async e => { cfg = await sv.setCfg({ autoReconnect: e.target.checked }); };
  $('#refreshSrc').onclick = loadSources;
  $('#refreshTvs').onclick = () => sv.refreshTvs();
  $('#addIp').onclick = async () => {
    const ip = $('#manualIp').value.trim();
    if (!(await sv.addTv(ip))) { toast('Esse IP não parece certo. Exemplo: 192.168.0.42'); return; }
    if (!cfg.manualIps.includes(ip)) cfg.manualIps.push(ip);
    $('#manualIp').value = '';
    renderTvs();
    toast('Procurando a TV em ' + ip + '…');
  };
  $('#stop').onclick = () => stopCast();

  sv.onTvs(list => {
    // TV que voltou com a versão nova: limpa o aviso de atualização.
    for (const tv of list) { const u = tvUpd[tv.id]; if (u && (u.s === 'reiniciando' || !maisNova(appVersion, tv.ver)) && u.s !== 'erro') delete tvUpd[tv.id]; }
    tvs = list; renderTvs();
  });
  sv.onTvUpdate(u => { tvUpd[u.id] = u; renderTvs(); if (u.s === 'em-dia') setTimeout(() => { delete tvUpd[u.id]; renderTvs(); }, 5000); });
  sv.onSig(m => {
    if (!cast) return;
    if (m.t === 'pause') {
      clearTimeout(retryTimer);
      cast.phase = 'pausada';
      pausarMidia();
      previaTexto('Aguardando o ShareVision voltar na TV…');
      renderTvs();
      return;
    }
    if (m.t === 'resume' && cast.phase === 'pausada') {
      cast.phase = 'reconectando';
      renderTvs();
      agendarReconexao(cast, 0);
      return;
    }
    if (m.t === 'stop') { toast(cast.tv.name + ' parou a transmissão.'); stopCast(); return; }

    if (m.t === 'padname') { tvPads[m.i] = m.name; renderPads(); registro('controle ' + (m.i + 1) + ': ' + m.name); return; }
    if (m.t === 'px') { if (tvPads[m.i]) tvPads[m.i] = tvPads[m.i].replace(/ \(desligado\)$/, '') + ' (desligado)'; renderPads(); return; }
    if (m.t === 'log') registro('TV: ' + m.m);
  });
  sv.onSigClosed(() => { registro('a conexão com a TV foi encerrada'); perdeu(); });
  sv.onStopRequest(() => stopCast());
  sv.onUpdate(renderUpdate);
  sv.onMainLog(m => registro(m));
  sv.onPrep(renderPrep);
  sv.onVdd(async ev => {
    if (ev.etapa === 'pronto') { await checarVdd(); toast('Monitor virtual instalado!'); registro('monitor virtual instalado'); return; }
    if (ev.etapa === 'erro') { registro('monitor virtual: ' + ev.m); await checarVdd(); }
    renderVdd(ev);
  });
  // sharevision://transmitir | parar | alternar (botão do DeckFriend, atalho...)
  sv.onLink(l => {
    const tv = tvs.find(t => t.id === l.tvId);
    registro('link: ' + l.acao + (tv ? ' (' + tv.name + ')' : ''));
    if (l.acao === 'parar' || (l.acao === 'alternar' && cast)) { if (cast) stopCast(); return; }
    if (!tv) { toast(l.tvNome ? 'Não achei a TV "' + l.tvNome + '" na rede.' : 'Nenhuma TV encontrada pra transmitir.'); return; }
    if (cast && cast.tv.id === tv.id) return;
    castTo(tv);
  });
  sv.onNative(ev => {
    if (!cast) return;
    if (ev.kind === 'log') registro(ev.m);
    if (ev.kind === 'stats') renderStatsNativo(ev);
    if (ev.kind === 'state') {
      if (ev.s === 'ffmpeg') {
        $('#previewOff').classList.remove('hidden');
        $('#previewOff').textContent = ev.etapa === 'baixando'
          ? 'Baixando o motor de vídeo (FFmpeg, ~' + (ev.mb || 100) + ' MB, só desta vez)… ' + (ev.p || 0) + '%'
          : ev.etapa === 'extraindo' ? 'Instalando o FFmpeg…' : 'Preparando o motor de vídeo…';
      }
      if (ev.s === 'ao-vivo' && cast.linked && cast.phase !== 'pausada') {
        previaTexto('A imagem vai direto da placa de vídeo pra TV.');
        cast.phase = 'ao-vivo'; sv.casting({ on: true, label: cast.tv.name }); renderTvs();
        registro('no ar: ' + ev.enc);
      }
      if (ev.s === 'erro' && cast.linked && cast.phase !== 'pausada') {
        erroVideo(new Error(ev.m));
        if (cast.phase === 'reconectando') agendarReconexao(cast);
      }
    }
  });
  sv.onHelper(h => { helperInfo = h; renderHelper(); });
  helperInfo = await sv.helper(); renderHelper();

  renderTvs();
  sv.refreshTvs();
  loadSources();
  // Miniaturas das janelas mudam o tempo todo: atualiza de vez em quando enquanto a janela está aberta.
  setInterval(() => { if (!document.hidden && !cast) loadSources(); }, 8000);
})();
