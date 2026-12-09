// Tela do ShareVision no PC.
const $ = s => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let cfg = {}, platform = 'win32', appVersion = '0.0.0';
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
let sources = [], srcTab = 'screen', selSrc = null;
// cast = { tv, stream, sender, phase: 'conectando'|'ao-vivo'|'reconectando', userStop }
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
    // Modo nativo escolhido mas a TV ainda não tem: avisa no card.
    if (platform === 'win32' && (cfg.engine || 'native') === 'native' && maisNova('0.3.0', tv.ver)) {
      d.querySelector('.info').appendChild(el('div', 'upd-line bad', 'Pro modo nativo, atualize o app desta TV (precisa da 0.3.0). Até lá, vai no motor compatível.'));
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
    b.onclick = () => on ? stopCast(true) : castTo(tv);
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
  const list = sources.filter(s => (srcTab === 'screen') === s.screen);
  if (!list.length) box.appendChild(el('p', 'hint', srcTab === 'screen' ? 'Nenhuma tela encontrada.' : 'Nenhuma janela aberta.'));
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
  if (cast && cast.native) {
    if (!id.startsWith('screen:')) toast('No modo nativo só dá pra transmitir a tela inteira: a janela vai pela tela principal.');
    ligarNativo();
    return;
  }
  if (cast && cast.sender && cast.phase !== 'conectando') {
    // Troca o que está passando na TV sem derrubar a conexão.
    try {
      const novo = await capturar(false);
      const velho = cast.stream;
      await cast.sender.replace(novo);
      velho.getVideoTracks().forEach(t => t.stop());
      const audio = velho.getAudioTracks();
      cast.stream = new MediaStream([...novo.getVideoTracks(), ...audio]);
      cast.sender.stream = cast.stream;
      vigiarFim(cast.stream);
      previa(cast.stream);
    } catch (e) { toast('Não deu pra trocar: ' + e.message); }
  }
}

// ---------- captura ----------
async function capturar(comSom = true) {
  const audioMode = comSom && platform === 'win32' ? cfg.audio : 'off';
  await sv.pick({ id: selSrc, audio: audioMode });
  const q = QUALIDADES[cfg.quality] || QUALIDADES.fluido;
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: q.fps, max: q.fps } },
    audio: audioMode !== 'off' ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 } : false,
  });
}

function vigiarFim(stream) {
  const v = stream.getVideoTracks()[0];
  if (v) v.onended = () => { if (cast && cast.stream === stream) { toast('A janela que estava passando fechou.'); stopCast(true); } };
}

// ---------- prévia ----------
// Uma foto por segundo, não vídeo ao vivo: com o app aberto na tela que está sendo transmitida,
// a prévia ao vivo vira um espelho infinito que muda 60 vezes por segundo e pesa pra TV.
let previaTimer = null, previaVideo = null;
function previa(stream) {
  clearInterval(previaTimer); previaTimer = null;
  const img = $('#preview');
  if (previaVideo) { previaVideo.srcObject = null; previaVideo = null; }
  if (!stream) { img.removeAttribute('src'); $('#previewOff').classList.remove('hidden'); $('#previewOff').textContent = 'Nada sendo transmitido.'; return; }
  $('#previewOff').classList.add('hidden');
  const v = previaVideo = document.createElement('video');
  v.muted = true; v.srcObject = new MediaStream(stream.getVideoTracks()); v.play().catch(() => { });
  const cv = document.createElement('canvas');
  const foto = () => {
    if (!v.videoWidth) return;
    cv.width = 480; cv.height = Math.round(480 * v.videoHeight / v.videoWidth);
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    img.src = cv.toDataURL('image/jpeg', 0.7);
  };
  setTimeout(foto, 300);
  previaTimer = setInterval(foto, 1000);
}

// ---------- motor de vídeo ----------
// Nativo: FFmpeg + encoder da placa de vídeo -> decodificador nativo da TV (menor atraso).
// Compatível: WebRTC (funciona em qualquer coisa, mas com mais atraso).
const usaNativo = tv => platform === 'win32' && (cfg.engine || 'native') === 'native' && !maisNova('0.3.0', tv.ver);

async function ligarNativo() {
  const c = cast;
  if (!c || !c.native) return;
  try {
    const r = await sv.nativeStart({ sourceId: selSrc, quality: cfg.quality });
    if (r) registro('modo nativo: tela ' + (r.idx + 1) + ' (' + r.screenH + 'p)');
  } catch (e) { registro('modo nativo: ' + e.message); toast('Modo nativo: ' + e.message); }
}

function previaNativa() {
  previa(null);
  $('#previewOff').classList.remove('hidden');
  $('#previewOff').textContent = 'Modo Jogo nativo: a imagem vai direto da placa de vídeo pra TV.';
}

// ---------- transmitir ----------
async function castTo(tv) {
  if (cast) await stopCast(true);
  tv = tvs.find(t => t.id === tv.id) || tv; // dados mais novos da TV (versão, tamanho)
  if (!selSrc) { toast('Escolha uma tela ou janela primeiro.'); return; }
  cast = { tv, phase: 'conectando', userStop: false, linked: false, native: usaNativo(tv) };
  registro('transmitindo pra ' + tv.name + ' (' + tv.ip + ')' + (cast.native ? ' no modo nativo' : ''));
  if (!cast.native && (cfg.engine || 'native') === 'native' && platform === 'win32') registro('o app desta TV é anterior à 0.3.0: usando o modo compatível (atualize a TV)');
  renderTvs();
  try {
    if (cast.native) {
      // No nativo a imagem sai pelo FFmpeg; daqui só o som (se tiver).
      if (cfg.audio !== 'off') {
        const st = await capturar(true);
        st.getVideoTracks().forEach(t => t.stop());
        cast.stream = new MediaStream(st.getAudioTracks());
      } else cast.stream = new MediaStream();
      previaNativa();
    } else {
      cast.stream = await capturar(true);
      vigiarFim(cast.stream);
      previa(cast.stream);
    }
    await conectar();
  } catch (e) {
    toast(e.message || String(e));
    await stopCast(true);
  }
}

// Liga o TCP com a TV (uma vez por transmissão) e negocia o WebRTC por cima dele.
async function conectar() {
  const c = cast;
  if (!c.linked) {
    c.hiWait = new Promise(r => { c.hiResolve = r; });
    await sv.connect(c.tv.id);
    if (cast !== c) return;
    c.linked = true;
    // Espera a TV contar o que ela decodifica no chip (versões antigas não contam: segue depois de 2 s).
    const hi = await Promise.race([c.hiWait, new Promise(r => setTimeout(() => r(null), 2000))]);
    if (hi && hi.codecs) {
      c.tvCaps = hi.codecs;
      registro('TV decodifica: ' + hi.codecs.map(x => x.c + (x.rtc ? '' : ' (sem webrtc)') + (x.hw ? ' no chip' : x.hw === false ? ' no processador' : ' ?')).join(', '));
    }
  }
  await negociar();
}

async function negociar() {
  const c = cast;
  if (!c) return;
  c.sender = c.sender || new Sender({
    send: m => sv.sigSend(m),
    onState: st => {
      if (cast !== c) return;
      registro('conexão: ' + st);
      if (st === 'connected') { c.falhas = 0; c.phase = 'ao-vivo'; sv.casting({ on: true, label: c.tv.name }); renderTvs(); }
      if (st === 'failed') perdeu();
    },
    onStats: st => { if (!c.native) renderStats(st); },
    log: registro,
    // Fila grande na TV: renegocia (zera o que estava acumulado) já no degrau mais leve.
    onFlush: () => { if (cast === c && !c.native) negociar().catch(e => registro('limpar: ' + e.message)); },
    onInput: m => {
      if (m.t === 'padname') { tvPads[m.i] = m.name; renderPads(); registro('controle ' + (m.i + 1) + ': ' + m.name); return; }
      if (m.t === 'px') { delete tvPads[m.i]; renderPads(); }
      sv.input(m);
    },
  });
  const tvInfo = tvs.find(t => t.id === c.tv.id) || c.tv;
  await c.sender.start(c.stream, cfg.quality, cfg.codec, { w: tvInfo.w, h: tvInfo.h }, c.tvCaps);
  if (c.native && !c.nativeOn) { c.nativeOn = true; ligarNativo(); }
}

function perdeu() {
  if (!cast || cast.userStop || cast.phase === 'reconectando') return;
  if (!cfg.autoReconnect) { toast('A conexão com a TV caiu.'); stopCast(true); return; }
  if (cast.sender) cast.sender.stopPeer();
  sv.input({ t: 'off' });
  if (cast.native) { sv.nativeStop(); cast.nativeOn = false; }
  cast.phase = 'reconectando';
  cast.falhas = (cast.falhas || 0) + 1;
  // Depois de algumas tentativas pelo mesmo TCP, derruba e liga de novo do zero.
  if (cast.falhas > 2 && cast.linked) { cast.linked = false; sv.sigClose(); }
  renderTvs();
  clearTimeout(retryTimer);
  const tentar = async () => {
    if (!cast || cast.phase !== 'reconectando') return;
    const tv = tvs.find(t => t.id === cast.tv.id);
    if (tv) {
      cast.tv = tv;
      try { await conectar(); return; } catch (e) { registro('reconectar: ' + e.message); cast && (cast.linked = false); }
    }
    retryTimer = setTimeout(tentar, 2500);
  };
  retryTimer = setTimeout(tentar, 1200);
}

const LOGS = [];
function registro(m) {
  console.log('[sv]', m);
  LOGS.push(new Date().toTimeString().slice(0, 8) + '  ' + m);
  if (LOGS.length > 60) LOGS.shift();
  const box = $('#log');
  if (box) { box.textContent = LOGS.join('\n'); box.scrollTop = box.scrollHeight; }
}

async function stopCast(byUser) {
  clearTimeout(retryTimer);
  if (!cast) return;
  const c = cast;
  c.userStop = !!byUser;
  cast = null;
  registro('transmissão parada');
  if (c.sender) c.sender.stop(); else if (c.stream) c.stream.getTracks().forEach(t => t.stop());
  if (c.native) sv.nativeStop();
  sv.sigClose();
  sv.casting({ on: false });
  sv.input({ t: 'off' });
  tvPads = {}; renderPads();
  previa(null);
  $('#stats').innerHTML = '';
  renderTvs();
}

// Quando muda qualidade ou codec no meio da transmissão, renegocia com o mesmo vídeo
// pela mesma conexão com a TV (sem desligar e ligar de novo).
async function reiniciarPeer() {
  if (!cast || !cast.sender || cast.phase === 'conectando') return;
  if (cast.native) { registro('modo nativo: nova qualidade (' + cfg.quality + ')'); ligarNativo(); return; }
  registro('renegociando (' + cfg.quality + ', ' + cfg.codec + ')');
  try { await conectar(); } catch (e) { toast(e.message); }
}

// Som mudou: captura de novo (o modo do som é escolhido na captura) e renegocia.
async function recapturar() {
  if (!cast || cast.phase === 'conectando') return;
  const c = cast;
  try {
    const novo = await capturar(true);
    if (cast !== c) { novo.getTracks().forEach(t => t.stop()); return; }
    const velho = c.stream;
    c.stream = novo;
    vigiarFim(novo);
    previa(novo);
    velho.getTracks().forEach(t => t.stop());
    await conectar();
  } catch (e) { toast('Não deu pra trocar o som: ' + e.message); }
}

// ---------- estatísticas ----------
function renderStats(s) {
  if (!cast) return;
  const box = $('#stats');
  const tv = s.tv || {};
  const item = (k, v, big) => `<div class="stat${big ? ' big' : ''}"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const lat = s.latency ? Math.round(s.latency) + ' <small>ms (estimado)</small>' : '<small>medindo…</small>';
  const enc = s.encoder ? (s.hw ? 'placa de vídeo' : /openh264|libvpx|libaom|dav1d/i.test(s.encoder) ? 'processador' : s.encoder) : '…';
  const limite = { cpu: 'processador no limite', bandwidth: 'rede no limite' }[s.limit];
  box.innerHTML =
    item('Atraso tela do PC → TV', lat, true) +
    item('Resolução', s.w ? `${s.w}×${s.h}` : '…') +
    item('Quadros por segundo', `${Math.round(s.fps || 0)} <small>→ TV ${Math.round(tv.fps || 0)}</small>`) +
    item('Banda', s.mbps != null ? s.mbps.toFixed(1) + ' <small>Mbps</small>' : '…') +
    item('Codec', `${s.codec || '…'} <small>PC: ${enc} · TV: ${tv.decoder ? (tv.hw === false ? 'processador' : tv.hw ? 'chip' : '?') : '…'}</small>`) +
    item('Rede (ida e volta)', s.rtt != null ? Math.round(s.rtt) + ' <small>ms</small>' : '…') +
    item('Perdas na TV', tv.lost != null ? tv.lost + ' <small>pacotes</small>' : '…') +
    (s.ajuste ? `<div class="stat big"><div class="k">Ajuste automático</div><div class="v" style="font-size:14px">${esc(s.ajuste)} <small>(a TV não dava conta)</small></div></div>` : '') +
    (limite ? `<div class="stat big"><div class="k">Aviso</div><div class="v" style="font-size:14px">${limite}</div></div>` : '');
}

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

const ENGINE_DESC = {
  native: 'Nativo: placa de vídeo do PC e chip da TV, sem navegador no meio. Menor atraso, pra jogar. Só tela inteira.',
  webrtc: 'Compatível: o motor antigo (WebRTC). Mais atraso, mas transmite janelas e funciona fora do Windows.',
};
function renderEngine() {
  const e = cfg.engine || 'native';
  document.querySelectorAll('#engine button').forEach(b => {
    b.classList.toggle('on', b.dataset.v === e);
    b.onclick = async () => {
      if (b.dataset.v === (cfg.engine || 'native')) return;
      cfg = await sv.setCfg({ engine: b.dataset.v }); renderEngine();
      if (cast) { const tv = cast.tv; await stopCast(true); castTo(tv); }
    };
  });
  $('#engineDesc').textContent = platform === 'win32' ? ENGINE_DESC[e] : 'O modo nativo só existe no Windows.';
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
      recapturar();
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
  renderQuality(); renderAudio(); renderEngine(); renderUpdate(i.update);
  $('#codec').value = cfg.codec;
  $('#codec').onchange = async e => { cfg = await sv.setCfg({ codec: e.target.value }); reiniciarPeer(); };
  $('#autoReconnect').checked = cfg.autoReconnect;
  $('#autoReconnect').onchange = async e => { cfg = await sv.setCfg({ autoReconnect: e.target.checked }); };
  document.querySelectorAll('.src-tabs button').forEach(b => b.onclick = () => {
    srcTab = b.dataset.tab;
    document.querySelectorAll('.src-tabs button').forEach(x => x.classList.toggle('on', x === b));
    renderSources();
  });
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
  $('#stop').onclick = () => stopCast(true);

  sv.onTvs(list => {
    // TV que voltou com a versão nova: limpa o aviso de atualização.
    for (const tv of list) { const u = tvUpd[tv.id]; if (u && (u.s === 'reiniciando' || !maisNova(appVersion, tv.ver)) && u.s !== 'erro') delete tvUpd[tv.id]; }
    tvs = list; renderTvs();
  });
  sv.onTvUpdate(u => { tvUpd[u.id] = u; renderTvs(); if (u.s === 'em-dia') setTimeout(() => { delete tvUpd[u.id]; renderTvs(); }, 5000); });
  sv.onSig(m => {
    if (!cast) return;
    if (m.t === 'stop') { toast(cast.tv.name + ' parou a transmissão.'); stopCast(true); return; }
    if (m.t === 'failed') { registro('a TV disse que a conexão falhou'); perdeu(); return; }
    if (m.t === 'hi') { if (cast.hiResolve) cast.hiResolve(m); return; }
    if (m.t === 'padname') { tvPads[m.i] = m.name; renderPads(); registro('controle ' + (m.i + 1) + ': ' + m.name); return; }
    if (m.t === 'px') { if (tvPads[m.i]) tvPads[m.i] = tvPads[m.i].replace(/ \(desligado\)$/, '') + ' (desligado)'; renderPads(); return; }
    if (cast.sender) cast.sender.handle(m);
  });
  sv.onSigClosed(() => { if (cast) cast.linked = false; registro('a TV fechou a conexão'); if (cast && !cast.userStop) perdeu(); });
  sv.onStopRequest(() => stopCast(true));
  sv.onUpdate(renderUpdate);
  sv.onMainLog(m => registro(m));
  sv.onNative(ev => {
    if (!cast || !cast.native) return;
    if (ev.kind === 'log') registro(ev.m);
    if (ev.kind === 'stats') renderStatsNativo(ev);
    if (ev.kind === 'state') {
      if (ev.s === 'ffmpeg') {
        $('#previewOff').classList.remove('hidden');
        $('#previewOff').textContent = ev.etapa === 'baixando'
          ? 'Baixando o motor de vídeo (FFmpeg, ~' + (ev.mb || 100) + ' MB, só desta vez)… ' + (ev.p || 0) + '%'
          : ev.etapa === 'extraindo' ? 'Instalando o FFmpeg…' : 'Preparando o motor de vídeo…';
      }
      if (ev.s === 'ao-vivo') {
        previaNativa();
        cast.phase = 'ao-vivo'; sv.casting({ on: true, label: cast.tv.name }); renderTvs();
        registro('modo nativo no ar: ' + ev.enc);
      }
      if (ev.s === 'erro') { registro('modo nativo: ' + ev.m); toast('Modo nativo: ' + ev.m); }
    }
  });
  sv.onHelper(h => { helperInfo = h; renderHelper(); });
  sv.onRumble(r => { if (cast && cast.sender) cast.sender.sendTv({ t: 'rumble', i: r.i, l: r.l, s: r.s }); });
  helperInfo = await sv.helper(); renderHelper();

  renderTvs();
  sv.refreshTvs();
  loadSources();
  // Miniaturas das janelas mudam o tempo todo: atualiza de vez em quando enquanto a janela está aberta.
  setInterval(() => { if (!document.hidden && !cast) loadSources(); }, 8000);
})();
