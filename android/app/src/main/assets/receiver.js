// Receptor WebRTC do ShareVision (roda dentro da WebView do app da TV).
// O lado nativo (Kotlin) cuida da rede local: responde quem procura TVs e repassa as linhas JSON
// que chegam do PC pelo TCP chamando SV.fromPc(linha). Pra responder, este código chama Android.send().
const SV = (() => {
  const A = window.Android || { send() { }, info() { return '{}'; }, log() { }, installUpdate() { } };
  const $ = s => document.querySelector(s);
  const send = m => A.send(JSON.stringify(m));
  const log = m => { try { A.log(String(m)); } catch { } console.log(m); };

  let info = {};
  let pc = null, pcName = '', playing = false, statsTimer = null, prev = null, overlayOn = false, lastBack = 0, msgTimer = null;
  let update = null, updating = false, lastStats = null;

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
    playing = false;
    $('#idle').classList.remove('hidden');
    $('#overlay').classList.add('hidden');
    setReady('Pronta pra receber');
    refreshInfo();
  }

  function showVideo() {
    playing = true;
    $('#idle').classList.add('hidden');
    if (overlayOn) $('#overlay').classList.remove('hidden');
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
    if (pc) { try { pc.close(); } catch { } }
    pc = null;
    const v = $('#v');
    v.srcObject = null;
  }

  async function onOffer(m) {
    closePc();
    setReady('Conectando com ' + (pcName || 'o PC') + '…', true);
    const p = pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    p.onicecandidate = e => { if (e.candidate && p === pc) send({ t: 'ice', c: e.candidate.toJSON() }); };
    p.ontrack = e => {
      // Sem fila: mostra cada quadro assim que dá pra decodificar.
      try { e.receiver.jitterBufferTarget = 0; } catch { }
      try { e.receiver.playoutDelayHint = 0; } catch { }
      const v = $('#v');
      const st = e.streams[0] || new MediaStream([e.track]);
      if (v.srcObject !== st) v.srcObject = st;
      v.play().catch(err => log('play: ' + err.message));
    };
    p.onconnectionstatechange = () => {
      if (p !== pc) return;
      log('conexão: ' + p.connectionState);
      if (p.connectionState === 'connected') { showVideo(); msg('Transmitindo de ' + (pcName || 'PC')); }
      if (p.connectionState === 'failed') { closePc(); showIdle(); msg('A conexão com o PC caiu.'); }
    };
    await p.setRemoteDescription({ type: 'offer', sdp: m.sdp });
    const ans = await p.createAnswer();
    ans.sdp = stereo(ans.sdp);
    await p.setLocalDescription(ans);
    send({ t: 'answer', sdp: p.localDescription.sdp });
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
    const out = { t: 'stats', fps: now.fps, w: now.w, h: now.h, lost: now.lost, decoder: now.decoder, hw: now.hw, rtt: now.rtt, freezes: now.freezes };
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
    const s = lastStats || {};
    const lat = (s.jb || 0) + (s.dec || 0) + (s.rtt || 0) / 2;
    const dec = s.decoder ? (s.hw === false ? 'processador' : 'chip de vídeo') : '…';
    $('#overlay').innerHTML =
      `<div class="lat">${Math.round(lat)} ms</div>` +
      `<div>rede + espera + decodificação aqui na TV</div>` +
      `<div><b>${s.w || '?'}×${s.h || '?'}</b> · <b>${Math.round(s.fps || 0)}</b> fps · <b>${s.mbps != null ? s.mbps.toFixed(1) : '…'}</b> Mbps</div>` +
      `<div>espera <b>${Math.round(s.jb || 0)}</b> ms · decodificação <b>${(s.dec || 0).toFixed(1)}</b> ms (${dec})</div>` +
      `<div>rede <b>${Math.round(s.rtt || 0)}</b> ms ida e volta · perdas <b>${s.lost || 0}</b></div>` +
      `<div class="tip">O atraso total aparece no PC. OK esconde isto.</div>`;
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
        send({ t: 'hi', name: info.name, ver: info.ver, w: info.w, h: info.h });
        setReady('Conectando com ' + pcName + '…', true);
        break;
      case 'offer': onOffer(m).catch(e => { log('offer: ' + e.message); msg('Erro ao conectar: ' + e.message, 5000); }); break;
      case 'ice': if (pc && m.c) pc.addIceCandidate(m.c).catch(e => log('ice: ' + e.message)); break;
      case 'bye': stop(false); break;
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
  function updateProgress(p) {
    const u = $('#upd');
    u.classList.remove('hidden');
    u.textContent = p >= 100 ? 'Instalando…' : 'Baixando a versão ' + update + '… ' + p + '%';
  }
  function updateFailed(e) { updating = false; msg('Não deu pra atualizar: ' + e, 5000); if (update) updateAvailable(update); }
  function refresh() { refreshInfo(); }

  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.keyCode === 23 || e.keyCode === 66) {
      if (playing) {
        overlayOn = !overlayOn;
        $('#overlay').classList.toggle('hidden', !overlayOn);
        if (overlayOn) drawOverlay();
      } else if (update && !updating) {
        updating = true; updateProgress(0); A.installUpdate();
      }
      e.preventDefault();
    }
  });

  refreshInfo();
  setInterval(() => { if (!playing) refreshInfo(); }, 5000);

  return { fromPc, pcGone, back, updateAvailable, updateProgress, updateFailed, refresh };
})();
