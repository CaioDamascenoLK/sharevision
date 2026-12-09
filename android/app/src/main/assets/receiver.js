// Receptor WebRTC do ShareVision (roda dentro da WebView do app da TV).
// O lado nativo (Kotlin) cuida da rede local: responde quem procura TVs e repassa as linhas JSON
// que chegam do PC pelo TCP chamando SV.fromPc(linha). Pra responder, este código chama Android.send().
const SV = (() => {
  const A = window.Android || { send() { }, info() { return '{}'; }, log() { }, installUpdate() { } };
  const $ = s => document.querySelector(s);
  const send = m => A.send(JSON.stringify(m));
  const LOGS = [];
  // Registro: vai pro logcat, pro PC (aparece em "Registro" no app do PC) e pro painel do OK.
  const log = m => {
    m = String(m);
    LOGS.push(new Date().toTimeString().slice(0, 8) + ' ' + m); if (LOGS.length > 8) LOGS.shift();
    try { A.log(m); } catch { }
    try { A.send(JSON.stringify({ t: 'log', m })); } catch { }
    console.log(m);
  };
  window.addEventListener('error', e => log('erro: ' + e.message));
  window.addEventListener('unhandledrejection', e => log('erro: ' + (e.reason && e.reason.message || e.reason)));

  let info = {};
  let audioEl = null;
  // Dois canais de dados com o PC: "sv" (rápido, sem reenvio: controle e mouse) e "svr" (confiável: cliques, nomes).
  let dcFast = null, dcRel = null;
  const padNames = {}, padState = {};
  let pc = null, session = null, pcName = '', playing = false, statsTimer = null, prev = null, overlayOn = false, lastBack = 0, msgTimer = null;
  let update = null, updating = false, lastStats = null;

  // Quais codecs esta TV decodifica no chip de vídeo (rápido) e quais só no processador (lento).
  const TESTES = [
    { c: 'H264', mime: 'video/H264', mse: 'video/mp4; codecs="avc1.42E01F"' },
    { c: 'VP9', mime: 'video/VP9', mse: 'video/webm; codecs="vp09.00.10.08"' },
    { c: 'AV1', mime: 'video/AV1', mse: 'video/mp4; codecs="av01.0.04M.08"' },
    { c: 'VP8', mime: 'video/VP8', mse: 'video/webm; codecs="vp8"' },
  ];
  const codecsP = (async () => {
    let rtc = [];
    try { rtc = (RTCRtpReceiver.getCapabilities('video') || { codecs: [] }).codecs.map(x => x.mimeType.toLowerCase()); } catch { }
    const out = [];
    for (const t of TESTES) {
      const r = { c: t.c, rtc: rtc.includes(t.mime.toLowerCase()), hw: null };
      try {
        const cfg = { width: 1920, height: 1080, bitrate: 15e6, framerate: 60 };
        let info = null;
        try { info = await navigator.mediaCapabilities.decodingInfo({ type: 'webrtc', video: { contentType: t.mime, ...cfg } }); } catch { }
        if (!info || !info.supported) info = await navigator.mediaCapabilities.decodingInfo({ type: 'media-source', video: { contentType: t.mse, ...cfg } });
        if (info && info.supported) r.hw = !!info.powerEfficient;
      } catch { }
      out.push(r);
    }
    return out;
  })();
  codecsP.then(c => log('codecs: ' + c.map(x => x.c + (x.rtc ? '' : '(sem webrtc)') + (x.hw ? ' chip' : x.hw === false ? ' processador' : ' ?')).join(', ')));

  function refreshInfo() {
    try { info = JSON.parse(A.info()); } catch { info = {}; }
    $('#tvName').textContent = info.name || 'TV';
    $('#tvIp').textContent = info.ip || 'sem rede';
    $('#ver').textContent = 'ShareVision ' + (info.ver || '');
  }

  function msg(text, ms = 2500) {
    const m = $('#msg');
    m.textContent = text; m.classList.remove('hidden');
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => m.classList.add('hidden'), ms);
  }

  function setReady(text, wait) {
    $('#readyTxt').textContent = text;
    $('.ready').classList.toggle('wait', !!wait);
  }

  function showIdle() {
    if (nativeOn) return;
    playing = false;
    try { A.setStreaming(false); } catch { }
    $('#idle').classList.remove('hidden');
    $('#overlay').classList.add('hidden');
    setReady('Pronta pra receber');
    refreshInfo();
  }

  function showVideo() {
    playing = true;
    try { A.setStreaming(true); } catch { }
    $('#idle').classList.add('hidden');
    if (overlayOn) $('#overlay').classList.remove('hidden');
  }

  function trocarLocal(cand) {
    if (!cand || !info.ip) return null;
    const m = cand.match(/ ([0-9a-f-]+\.local) /i);
    return m ? cand.replace(m[1], info.ip) : null;
  }
  function resumo(cand) {
    const p = (cand || '').split(' ');
    return (p[7] || '?') + ' ' + (p[2] || '') + ' ' + (p[4] || '?') + ':' + (p[5] || '?');
  }

  // Pede som estéreo de qualidade em vez do padrão de chamada de voz.
  function stereo(sdp) {
    const lines = sdp.split('\r\n');
    const pts = lines.map(l => l.match(/^a=rtpmap:(\d+) opus\//i)).filter(Boolean).map(m => m[1]);
    for (const pt of pts) {
      const i = lines.findIndex(l => l.startsWith('a=fmtp:' + pt + ' '));
      if (i >= 0 && !/stereo=1/.test(lines[i])) lines[i] += ';stereo=1;sprop-stereo=1;maxaveragebitrate=256000';
    }
    return lines.join('\r\n');
  }

  function closePc() {
    clearInterval(statsTimer); statsTimer = null; prev = null;
    dcFast = null; dcRel = null;
    soltarTudo();
    if (pc) { try { pc.close(); } catch { } }
    pc = null;
    session = null;
    if (audioEl) { audioEl.srcObject = null; audioEl.remove(); audioEl = null; }
    const v = $('#v');
    if (v.srcObject) {
      v.srcObject = null;
      const novo = v.cloneNode(false);
      v.replaceWith(novo);
    }
  }

  async function onOffer(m) {
    const eraAoVivo = playing;
    closePc();
    session = m.s;
    const sess = m.s;
    if (!eraAoVivo) setReady('Conectando com ' + (pcName || 'o PC') + '…', true);
    log('nova negociação ' + sess);
    const p = pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    p.onicecandidate = e => {
      if (!e.candidate || p !== pc) return;
      const c = e.candidate.toJSON();
      send({ t: 'ice', s: sess, c });
      // O Chrome esconde o IP da TV atrás de um nome "xxxx.local", que muita rede não deixa o PC descobrir.
      // A TV sabe o próprio IP, então manda também uma cópia com o IP de verdade.
      const real = trocarLocal(c.candidate);
      if (real) { send({ t: 'ice', s: sess, c: { ...c, candidate: real } }); log('candidato da TV: ' + resumo(real) + ' (era .local)'); }
      else log('candidato da TV: ' + resumo(c.candidate));
    };
    p.oniceconnectionstatechange = () => { if (p === pc) log('ice: ' + p.iceConnectionState); };
    p.ontrack = e => {
      // Sem fila: mostra cada quadro assim que dá pra decodificar.
      try { e.receiver.jitterBufferTarget = 0; } catch { }
      try { e.receiver.playoutDelayHint = 0; } catch { }
      const st = new MediaStream([e.track]);
      if (e.track.kind === 'video') {
        const v = $('#v');
        v.srcObject = st;
        v.play().catch(err => log('play: ' + err.message));
      } else {
        // Som num elemento próprio: não fica preso à imagem.
        if (audioEl) { audioEl.srcObject = null; audioEl.remove(); }
        audioEl = document.createElement('audio');
        audioEl.autoplay = true;
        audioEl.srcObject = st;
        document.body.appendChild(audioEl);
        audioEl.play().catch(err => log('som: ' + err.message));
      }
    };
    p.ondatachannel = e => {
      const ch = e.channel;
      if (ch.label === 'svr') {
        dcRel = ch;
        ch.onopen = () => { };
        ch.onmessage = ev => fromPcData(ev.data);
      } else {
        dcFast = ch;
        ch.onmessage = ev => fromPcData(ev.data);
      }
    };
    p.onconnectionstatechange = () => {
      if (p !== pc) return;
      log('conexão: ' + p.connectionState);
      if (p.connectionState === 'connected') { const novo = !playing; showVideo(); if (novo) msg('Transmitindo de ' + (pcName || 'PC')); }
      if (p.connectionState === 'failed') { closePc(); showIdle(); msg('A conexão com o PC caiu.'); send({ t: 'failed' }); }
    };
    await p.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    if (p !== pc) return;
    const ans = await p.createAnswer();
    ans.sdp = stereo(ans.sdp);
    refreshInfo();
    await p.setLocalDescription(ans);
    if (p !== pc) return;
    // Mesma troca do nome .local pelo IP nos candidatos que já vieram dentro da resposta.
    const sdp = p.localDescription.sdp.split('\r\n').map(l => {
      if (!l.startsWith('a=candidate:')) return l;
      const real = trocarLocal(l.slice(2));
      return real ? l + '\r\na=' + real : l;
    }).join('\r\n');
    send({ t: 'answer', s: sess, sdp });
    log('resposta enviada; IP desta TV: ' + (info.ip || 'desconhecido'));
    statsTimer = setInterval(stats, 1000);
  }

  async function stats() {
    if (!pc) return;
    let r; try { r = await pc.getStats(); } catch { return; }
    const now = { t: performance.now() };
    r.forEach(s => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        Object.assign(now, {
          bytes: s.bytesReceived, fps: s.framesPerSecond || 0, w: s.frameWidth, h: s.frameHeight,
          dec: s.totalDecodeTime, frames: s.framesDecoded, jbd: s.jitterBufferDelay, jbn: s.jitterBufferEmittedCount,
          lost: s.packetsLost, decoder: s.decoderImplementation, hw: s.powerEfficientDecoder, freezes: s.freezeCount,
        });
      }
      if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') now.rtt = (s.currentRoundTripTime || 0) * 1000;
    });
    const out = { t: 'stats', s: session, fps: now.fps, w: now.w, h: now.h, lost: now.lost, decoder: now.decoder, hw: now.hw, rtt: now.rtt, freezes: now.freezes };
    if (prev && now.frames > prev.frames) {
      out.dec = ((now.dec - prev.dec) / (now.frames - prev.frames)) * 1000;
      if (now.jbn > prev.jbn) out.jb = ((now.jbd - prev.jbd) / (now.jbn - prev.jbn)) * 1000;
      out.mbps = ((now.bytes - prev.bytes) * 8) / ((now.t - prev.t) / 1000) / 1e6;
    }
    prev = now;
    lastStats = out;
    send(out);
    if (overlayOn && playing) drawOverlay();
  }

  function drawOverlay() {
    if (nativeOn && nst) {
      $('#overlay').innerHTML =
        `<div class="lat">${nst.dec.toFixed(1)} ms</div>` +
        `<div>da chegada do quadro até a tela (decodificação nativa)</div>` +
        `<div><b>${nst.w}×${nst.h}</b> · <b>${Math.round(nst.fps)}</b> fps na tela · <b>${Math.round(nst.rfps)}</b> chegando · <b>${nst.mbps.toFixed(1)}</b> Mbps</div>` +
        `<div>decodificador <b>${nst.decoder}</b></div>` +
        `<div class="tip">O atraso total aparece no PC. Info esconde isto.</div>` +
        (LOGS.length ? `<div class="logs">${LOGS.slice(-4).map(l => l.replace(/[<&]/g, '')).join('<br>')}</div>` : '');
      return;
    }
    const s = lastStats || {};
    const lat = (s.jb || 0) + (s.dec || 0) + (s.rtt || 0) / 2;
    const dec = s.decoder ? (s.hw === false ? 'processador' : 'chip de vídeo') : '…';
    $('#overlay').innerHTML =
      `<div class="lat">${Math.round(lat)} ms</div>` +
      `<div>rede + espera + decodificação aqui na TV</div>` +
      `<div><b>${s.w || '?'}×${s.h || '?'}</b> · <b>${Math.round(s.fps || 0)}</b> fps · <b>${s.mbps != null ? s.mbps.toFixed(1) : '…'}</b> Mbps</div>` +
      `<div>espera <b>${Math.round(s.jb || 0)}</b> ms · decodificação <b>${(s.dec || 0).toFixed(1)}</b> ms (${dec})</div>` +
      `<div>rede <b>${Math.round(s.rtt || 0)}</b> ms ida e volta · perdas <b>${s.lost || 0}</b></div>` +
      `<div class="tip">O atraso total aparece no PC. Info esconde isto.</div>` +
      (LOGS.length ? `<div class="logs">${LOGS.slice(-4).map(l => l.replace(/[<&]/g, '')).join('<br>')}</div>` : '');
  }

  function stop(byTv) {
    if (byTv) send({ t: 'stop' });
    closePc();
    showIdle();
  }

  // ---------- chamado pelo Kotlin ----------
  function fromPc(line) {
    let m; try { m = JSON.parse(line); } catch { return; }
    switch (m.t) {
      case 'hello':
        pcName = m.pc || 'PC';
        refreshInfo();
        if (!info.ip && m.tvIp) info.ip = m.tvIp;
        codecsP.then(codecs => send({ t: 'hi', name: info.name, ver: info.ver, w: info.w, h: info.h, codecs }));
        if (!playing) setReady('Conectando com ' + pcName + '…', true);
        break;
      case 'offer': onOffer(m).catch(e => { log('offer: ' + e.message); msg('Erro ao conectar: ' + e.message, 5000); }); break;
      case 'ice':
        if (pc && m.c && (m.s == null || m.s === session)) pc.addIceCandidate(m.c).catch(e => log('ice: ' + e.message));
        break;
      case 'bye': stop(false); break;
      case 'prep': prep(m); break;
      case 'update':
        if (!updating) { updating = true; A.installUpdate(); }
        break;
    }
  }

  function pcGone() {
    if (playing) msg((pcName || 'O PC') + ' parou de transmitir.');
    stop(false);
  }

  // Botão voltar: com vídeo na tela, precisa apertar duas vezes pra parar. Devolve true se usou o botão.
  function back() {
    if (!playing && !pc) return false;
    const t = Date.now();
    if (t - lastBack < 2500) { stop(true); msg('Transmissão parada.'); return true; }
    lastBack = t;
    msg('Aperte voltar de novo pra parar a transmissão');
    return true;
  }

  function updateAvailable(v) {
    update = v;
    const u = $('#upd');
    u.textContent = 'Versão ' + v + ' disponível. Aperte OK pra atualizar.';
    u.classList.remove('hidden');
  }
  // Andamento da atualização: mostra na tela e conta pro PC (o app do PC mostra no card da TV).
  const UPD_TXT = {
    procurando: () => 'Procurando a versão nova…',
    baixando: p => 'Baixando a versão ' + (update || 'nova') + '… ' + p + '%',
    instalando: () => 'Instalando…',
    confirme: () => 'Confirme a atualização na tela',
    permissao: () => 'Libere "instalar apps desconhecidos" pro ShareVision e volte aqui',
    'em-dia': (p, m) => 'Já está na versão mais nova (' + m + ')',
    erro: (p, m) => 'Não deu pra atualizar: ' + m,
  };
  function updateStatus(code, p, m) {
    const u = $('#upd');
    const f = UPD_TXT[code];
    if (f) { u.textContent = f(p, m); u.classList.remove('hidden'); }
    if (code === 'permissao') updating = false;
    if (code === 'erro' || code === 'em-dia') { updating = false; msg(u.textContent, 5000); }
    try { A.send(JSON.stringify({ t: 'upd', s: code, p, m })); } catch { }
  }
  function updateProgress(p) { updateStatus(p >= 100 ? 'instalando' : 'baixando', p, ''); }
  function updateFailed(e) { updateStatus('erro', 0, e); }
  // ---------- preparação do FFmpeg no PC (tela de carregamento) ----------
  function prep(m) {
    const box = $('#prep');
    if (m.etapa === 'pronto' || m.etapa === 'erro') { box.classList.add('hidden'); if (m.etapa === 'erro') msg('O PC não conseguiu baixar o motor de vídeo: ' + (m.m || ''), 6000); return; }
    box.classList.remove('hidden');
    setReady('Preparando…', true);
    if (m.etapa === 'baixando') {
      $('#prepTxt').textContent = 'Baixando o motor de vídeo no PC… ' + (m.p || 0) + '%';
      $('#prepBar').style.width = (m.p || 0) + '%';
    } else if (m.etapa === 'extraindo') { $('#prepTxt').textContent = 'Instalando o motor de vídeo no PC…'; $('#prepBar').style.width = '100%'; }
    else { $('#prepTxt').textContent = 'Preparando o motor de vídeo no PC…'; $('#prepBar').style.width = '3%'; }
  }

  // ---------- vídeo nativo (o Kotlin desenha por baixo da página) ----------
  let nativeOn = false, nst = null;
  function nativeVideo(on) {
    nativeOn = on;
    document.body.classList.toggle('native', on);
    document.documentElement.style.background = on ? 'transparent' : '';
    if (on) {
      playing = true;
      $('#prep').classList.add('hidden');
      $('#idle').classList.add('hidden');
      if (overlayOn) $('#overlay').classList.remove('hidden');
      msg('Modo Jogo nativo' + (pcName ? ' · ' + pcName : ''));
    } else if (!pc) {
      showIdle();
    }
  }
  function nativeStats(j) { nst = j; if (overlayOn && nativeOn) drawOverlay(); }

  function backgrounded() { if (playing || pc) stop(true); }
  function refresh() { refreshInfo(); }

  // ---------- controle e mouse ----------
  // Mouse, cliques e teclas vão pela conexão de controle (TCP direto pro PC): não caem quando o
  // vídeo renegocia e não dependem do canal de dados do WebRTC.
  function sendFast(m) { send(m); }
  function sendRel(m) { send(m); }

  function fromPcData(d) {
    let m; try { m = JSON.parse(d); } catch { return; }
    if (m.t === 'rumble') { try { A.rumble(m.i, m.l | 0, m.s | 0); } catch { } }
  }

  // Controle de videogame (o Kotlin chama a cada mudança).
  function pad(i, b, lx, ly, rx, ry, lt, rt) {
    padState[i] = [i, b, lx, ly, rx, ry, lt, rt];
    sendFast({ t: 'p', v: padState[i] });
  }

  // (O Kotlin já avisou o PC direto; aqui é só o aviso na tela.)
  function padConnected(i, name) {
    padNames[i] = name;
    msg('Controle ' + (i + 1) + ' conectado: ' + name);
  }
  function padOff(i) {
    delete padNames[i]; delete padState[i];
    msg('Controle ' + (i + 1) + ' desconectado');
  }

  // Controle remoto como mouse: setinhas mexem (acelerando), OK clica, segurar OK = botão direito.
  // Alguns controles (HDMI-CEC) mandam "apertou/soltou" repetido enquanto você segura: um "soltou"
  // muito rápido não para o cursor na hora, espera um pouquinho pra ver se vem outro "apertou".
  const held = new Map(); // tecla -> segura até (ms) ou Infinity
  let moveTimer = null, moveT0 = 0, okTimer = null, lastMove = 0;
  const downAt = {}, upAt = {};
  function click(b) { sendRel({ t: 'mb', b, d: 1 }); sendRel({ t: 'mb', b, d: 0 }); }
  function moveTick() {
    const now = performance.now();
    for (const [k, ate] of held) if (ate < now) held.delete(k);
    if (!held.size) { clearInterval(moveTimer); moveTimer = null; lastMove = now; return; }
    const t = (now - moveT0) / 1000;
    const v = Math.round(Math.min(40, 9 + t * 60));
    let dx = 0, dy = 0;
    if (held.has('left')) dx -= v;
    if (held.has('right')) dx += v;
    if (held.has('up')) dy -= v;
    if (held.has('down')) dy += v;
    if (dx || dy) sendFast({ t: 'mm', dx, dy });
  }
  function soltarTudo() {
    held.clear(); clearInterval(moveTimer); moveTimer = null; clearTimeout(okTimer);
    if (typeof rolando !== 'undefined') { rolando.clear(); clearInterval(rolaTimer); rolaTimer = null; }
  }
  function togglePanel() {
    overlayOn = !overlayOn;
    $('#overlay').classList.toggle('hidden', !overlayOn);
    if (overlayOn) drawOverlay();
  }
  // Modo rolagem: setas rolam (suave, acelerando enquanto segura), OK volta pro mouse.
  let rolagem = false, rolaTimer = null, rolaT0 = 0;
  const rolando = new Set();
  function rolaTick() {
    if (!rolando.size) { clearInterval(rolaTimer); rolaTimer = null; return; }
    const t = (performance.now() - rolaT0) / 1000;
    const v = Math.round(Math.min(360, 40 + t * 260));
    if (rolando.has('up')) send({ t: 'wh', d: v });
    if (rolando.has('down')) send({ t: 'wh', d: -v });
    if (rolando.has('right')) send({ t: 'hw', d: v });
    if (rolando.has('left')) send({ t: 'hw', d: -v });
  }
  function setRolagem(on) {
    rolagem = on;
    rolando.clear(); clearInterval(rolaTimer); rolaTimer = null;
    $('#rola').classList.toggle('hidden', !on);
    msg(on ? 'Modo rolagem: setas rolam a página · OK volta pro mouse' : 'Modo mouse', 2000);
  }

  function rk(k, down) {
    if (!playing) return;
    const now = performance.now();
    if (k === 'scroll') { if (down) setRolagem(!rolagem); return; }
    if (rolagem) {
      if (k === 'ok') { if (down) setRolagem(false); return; }
      if (['up', 'down', 'left', 'right'].includes(k)) {
        if (down) { rolando.add(k); if (!rolaTimer) { rolaT0 = now; rolaTick(); rolaTimer = setInterval(rolaTick, 33); } }
        else rolando.delete(k);
        return;
      }
    }
    switch (k) {
      case 'ok':
        // Clica na hora que aperta; segurando, também abre o botão direito.
        if (down) { click('l'); clearTimeout(okTimer); okTimer = setTimeout(() => click('r'), 600); }
        else clearTimeout(okTimer);
        return;
      case 'play': if (down) sendRel({ t: 'key', vk: 179 }); return;
      case 'next': if (down) sendRel({ t: 'key', vk: 176 }); return;
      case 'prev': if (down) sendRel({ t: 'key', vk: 177 }); return;
      case 'wheelup': if (down) sendRel({ t: 'wh', d: 240 }); return;
      case 'wheeldown': if (down) sendRel({ t: 'wh', d: -240 }); return;
      case 'panel': if (down) togglePanel(); return;
    }
    if (down) {
      downAt[k] = now;
      held.set(k, Infinity);
      if (!moveTimer) {
        // Continua a aceleração se tinha acabado de mexer (controle que manda toques repetidos).
        if (now - lastMove > 250) moveT0 = now;
        moveTick();
        moveTimer = setInterval(moveTick, 16);
      }
    } else {
      // Toque rápido logo depois de outro toque rápido = controle mandando repetição: segue andando.
      // Um toque isolado anda só um pouquinho (bom pra mirar).
      const curto = now - (downAt[k] || 0) < 90;
      if (curto && now - (upAt[k] || 0) < 300) held.set(k, now + 140); else held.delete(k);
      upAt[k] = now;
    }
  }

  // Fora da transmissão, OK instala a atualização.
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.keyCode === 23 || e.keyCode === 66) {
      if (!playing && update && !updating) { updating = true; A.installUpdate(); }
      e.preventDefault();
    }
  });

  refreshInfo();
  setInterval(() => { if (!playing) refreshInfo(); }, 5000);

  return { fromPc, pcGone, back, updateAvailable, updateProgress, updateFailed, updateStatus, backgrounded, refresh, pad, padConnected, padOff, rk, nativeVideo, nativeStats, log };
})();
