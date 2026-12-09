// Emissor WebRTC do ShareVision. Não sabe nada de Electron: recebe uma função pra mandar
// mensagens de sinalização e chama handle() com o que a TV responder.
// (O teste automático usa este mesmo arquivo num Chrome comum.)

const QUALIDADES = {
  jogo: { nome: 'Jogo', desc: '1080p a 60 fps com o mínimo de atraso: banda alta, nada de fila. Pede PC no cabo e TV no 5 GHz.', w: 1920, h: 1080, fps: 60, br: 25e6, hint: 'motion' },
  fluido: { nome: 'Fluido', desc: '1080p a 60 fps. Vídeos e jogos.', w: 1920, h: 1080, fps: 60, br: 16e6, hint: 'motion' },
  nitido: { nome: 'Nítido', desc: 'Até 1440p a 30 fps. Texto e código lisinhos.', w: 2560, h: 1440, fps: 30, br: 14e6, hint: 'detail' },
  leve: { nome: 'Leve', desc: '720p a 30 fps. Wi-Fi fraco ou 2.4 GHz.', w: 1280, h: 720, fps: 30, br: 4e6, hint: 'motion' },
  maximo: { nome: 'Máximo', desc: 'Resolução da TV (até 4K) a 60 fps. Pede rede boa.', w: 3840, h: 2160, fps: 60, br: 35e6, hint: 'motion' },
};

function mexerFmtp(sdp, codecRe, extra) {
  // Acrescenta parâmetros na linha a=fmtp de cada codec que casa com codecRe (cria a linha se não existir).
  const lines = sdp.split('\r\n');
  const pts = [];
  for (const l of lines) { const m = l.match(/^a=rtpmap:(\d+) ([^/]+)\//); if (m && codecRe.test(m[2])) pts.push(m[1]); }
  for (const pt of pts) {
    const i = lines.findIndex(l => l.startsWith('a=fmtp:' + pt + ' '));
    if (i >= 0) {
      const have = new Set(lines[i].slice(lines[i].indexOf(' ') + 1).split(';').map(s => s.split('=')[0].trim()));
      const add = Object.entries(extra).filter(([k]) => !have.has(k)).map(([k, v]) => k + '=' + v);
      if (add.length) lines[i] += ';' + add.join(';');
    } else {
      const j = lines.findIndex(l => l.startsWith('a=rtpmap:' + pt + ' '));
      lines.splice(j + 1, 0, 'a=fmtp:' + pt + ' ' + Object.entries(extra).map(([k, v]) => k + '=' + v).join(';'));
    }
  }
  return lines.join('\r\n');
}

// Escolhe o codec que a TV decodifica no chip de vídeo. Decodificar no processador da TV é o que
// faz a fila crescer e o atraso ir pra vários segundos.
function escolherCodec(caps) {
  if (!Array.isArray(caps) || !caps.length) return { codec: 'h264', motivo: 'a TV não informou os codecs' };
  const tem = c => caps.find(x => x.c === c && x.rtc);
  for (const c of ['H264', 'VP9', 'AV1', 'VP8']) { const x = tem(c); if (x && x.hw) return { codec: c.toLowerCase(), motivo: 'a TV decodifica ' + c + ' no chip de vídeo', hw: true }; }
  for (const c of ['H264', 'VP8', 'VP9']) { const x = tem(c); if (x) return { codec: c.toLowerCase(), motivo: 'a TV não tem codec no chip pra transmissão; ' + c + ' no processador dela', hw: false }; }
  return { codec: 'h264', motivo: 'padrão' };
}

// Degraus do ajuste automático quando a TV não dá conta.
const DEGRAUS = [null, { fps: 30 }, { fps: 30, h: 720 }, { fps: 30, h: 540 }, { fps: 24, h: 480 }];

function preferirCodec(tr, codec) {
  if (!tr.setCodecPreferences || !window.RTCRtpSender || !RTCRtpSender.getCapabilities) return;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps) return;
  const alvo = { h264: 'video/H264', vp8: 'video/VP8', vp9: 'video/VP9', av1: 'video/AV1' }[codec === 'auto' ? 'h264' : codec] || 'video/H264';
  const nota = c => {
    if (c.mimeType !== alvo) return 99;
    const f = c.sdpFmtpLine || '';
    if (alvo !== 'video/H264') return 0;
    // Baseline com packetization-mode=1 é o caminho mais testado do encoder por hardware.
    return (f.includes('packetization-mode=1') ? 0 : 2) + (f.includes('42e01f') ? 0 : 1);
  };
  const ordenado = [...caps.codecs].sort((a, b) => nota(a) - nota(b));
  try { tr.setCodecPreferences(ordenado); } catch (e) { console.warn('codec', e); }
}

// "Restos" de imagem em áreas escuras: quando a tela para de mudar, o Chrome para de mandar quadros
// e o codificador nunca limpa o que ficou mal desenhado. Aqui, quando a tela fica parada, o último
// quadro é reenviado algumas vezes: o codificador usa esses quadros pra refinar a imagem até ficar limpa.
// (Usa o "breakout box" do Chrome; se não existir, manda a captura direto.)
function comRefino(track) {
  if (typeof MediaStreamTrackProcessor === 'undefined' || typeof MediaStreamTrackGenerator === 'undefined') return { track, stop() { } };
  try {
    const proc = new MediaStreamTrackProcessor({ track });
    const gen = new MediaStreamTrackGenerator({ kind: 'video' });
    gen.contentHint = track.contentHint;
    const reader = proc.readable.getReader();
    const writer = gen.writable.getWriter();
    let last = null, lastAt = 0, lastTs = 0, repeats = 0, done = false;
    (async () => {
      try {
        for (;;) {
          const { value, done: fim } = await reader.read();
          if (fim || done) { if (value) value.close(); break; }
          if (last) last.close();
          last = value.clone();
          lastAt = performance.now(); lastTs = value.timestamp; repeats = 0;
          writer.write(value).catch(() => { });
        }
      } catch { }
      parar();
    })();
    // Até ~3 s de refino depois que a tela parou (10 por segundo), aí descansa até mudar de novo.
    const timer = setInterval(() => {
      if (!last || done) return;
      const parado = performance.now() - lastAt;
      if (parado < 150 || repeats >= 30) return;
      repeats++;
      lastTs += 100000;
      try { writer.write(new VideoFrame(last, { timestamp: lastTs })).catch(() => { }); } catch { }
    }, 100);
    function parar() {
      if (done) return;
      done = true;
      clearInterval(timer);
      try { reader.cancel(); } catch { }
      try { writer.close(); } catch { }
      if (last) { try { last.close(); } catch { } last = null; }
      try { gen.stop(); } catch { }
    }
    return { track: gen, stop: parar };
  } catch (e) {
    console.warn('refino', e);
    return { track, stop() { } };
  }
}

class Sender {
  constructor({ send, onState, onStats, log, onInput, onFlush }) {
    this.send = send; this.onState = onState || (() => { }); this.onStats = onStats || (() => { });
    this.onInput = onInput || (() => { });
    this.onFlushCb = onFlush || null;
    this.log = log || (() => { });
    this.pc = null; this.stream = null; this.q = QUALIDADES.fluido; this.session = 0;
    this.nivel = 0; this.ruim = 0; this.bom = 0; this.ultimoAjuste = 0; this.ultimaLimpeza = 0;
    this.onFlush = null; this.tvStats = null; this.prev = null; this.timer = null;
  }

  async start(stream, quality, codec, tvSize, tvCaps) {
    this.stopPeer();
    this.stream = stream;
    this.base = { ...(QUALIDADES[quality] || QUALIDADES.fluido) };
    if (tvSize && tvSize.w && tvSize.h) { this.base.w = Math.min(this.base.w, Math.max(tvSize.w, tvSize.h)); this.base.h = Math.min(this.base.h, Math.min(tvSize.w, tvSize.h)); }
    if (!codec || codec === 'auto') {
      const e = escolherCodec(tvCaps);
      codec = e.codec;
      this.log('codec: ' + codec.toUpperCase() + ' (' + e.motivo + ')');
      // Sem chip de vídeo na TV: já começa mais leve.
      if (e.hw === false && this.nivel < 2) this.nivel = 2;
    }
    // Mantém o degrau do ajuste automático entre renegociações (zera quando a qualidade muda).
    if (this.qualidade !== quality) { this.qualidade = quality; if (!(this.nivel >= 2 && tvCaps && escolherCodec(tvCaps).hw === false)) this.nivel = 0; }
    this.q = this.comDegrau();
    this.ruim = 0; this.ultimoAjuste = performance.now();
    const v = stream.getVideoTracks()[0];
    const a = stream.getAudioTracks()[0];
    if (v) {
      v.contentHint = this.q.hint;
      try { await v.applyConstraints({ width: { max: this.q.w }, height: { max: this.q.h }, frameRate: { max: this.q.fps } }); } catch (e) { this.log('Não deu pra ajustar a captura: ' + e.message); }
    }
    const sess = this.session = Date.now() % 1e9;
    const pc = this.pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    pc.onicecandidate = e => { if (e.candidate && pc === this.pc) this.send({ t: 'ice', s: sess, c: e.candidate.toJSON() }); };
    pc.oniceconnectionstatechange = () => {
      if (pc !== this.pc) return;
      this.log('ice: ' + pc.iceConnectionState);
      clearTimeout(this.iceTimer);
      if (pc.iceConnectionState === 'checking') {
        this.iceTimer = setTimeout(() => {
          if (pc === this.pc && pc.iceConnectionState === 'checking') this.log('PC e TV ainda não se acharam pela rede (firewall? rede de convidados? TV no cabo e PC no Wi-Fi isolado?)');
        }, 6000);
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      this.onState(pc.connectionState);
      if (pc.connectionState === 'connected') this.ajustarEnvio();
    };
    // Vídeo e som em "streams" separados de propósito: assim a TV não segura a imagem esperando
    // sincronizar com o buffer do som (lip sync), e o vídeo aparece o mais rápido possível.
    if (v) {
      const tr = pc.addTransceiver(this.envio(v), { direction: 'sendonly', streams: [new MediaStream([this.envio(v)])] });
      preferirCodec(tr, codec);
    }
    if (a) pc.addTransceiver(a, { direction: 'sendonly', streams: [new MediaStream([a])] });
    // Canais de dados com a TV: "sv" rápido (controle e mouse, sem fila nem reenvio)
    // e "svr" confiável (cliques, teclas, nomes dos controles, vibração).
    this.dc = pc.createDataChannel('sv', { ordered: false, maxRetransmits: 0 });
    this.dc.onmessage = e => this.onData(e.data);
    this.dcRel = pc.createDataChannel('svr');
    this.dcRel.onmessage = e => this.onData(e.data);
    const offer = await pc.createOffer();
    offer.sdp = mexerFmtp(offer.sdp, /^opus$/i, { 'sprop-stereo': 1, stereo: 1, maxaveragebitrate: 256000, usedtx: 0 });
    await pc.setLocalDescription(offer);
    this.send({ t: 'offer', s: sess, sdp: pc.localDescription.sdp, q: { w: this.q.w, h: this.q.h, fps: this.q.fps } });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.medir(), 1000);
  }

  comDegrau() {
    const d = DEGRAUS[this.nivel] || null;
    const q = { ...this.base };
    if (d) {
      if (d.fps) q.fps = Math.min(q.fps, d.fps);
      if (d.h && d.h < q.h) { q.w = Math.round(q.w * d.h / q.h); q.h = d.h; }
      q.br = Math.min(q.br, d.h ? (d.h >= 720 ? 8e6 : 5e6) : 12e6);
    }
    return q;
  }

  async aplicarDegrau() {
    this.q = this.comDegrau();
    const v = this.refino ? this.refino.orig : (this.stream && this.stream.getVideoTracks()[0]);
    if (v) { try { await v.applyConstraints({ width: { max: this.q.w }, height: { max: this.q.h }, frameRate: { max: this.q.fps } }); } catch { } }
    if (this.pc) await this.ajustarEnvio();
  }

  descricaoAjuste() {
    if (!this.nivel) return null;
    return this.q.h + 'p ' + this.q.fps + ' fps';
  }

  // Ajuste automático: se a TV está recebendo menos quadros do que o PC manda, ou a fila dela
  // está crescendo, desce um degrau. Se a fila passou de meio segundo, zera na hora.
  adaptar(out, tv) {
    const agora = performance.now();
    const fila = tv.jb || 0;
    const atras = out.fps >= 20 && tv.fps != null && tv.fps < out.fps * 0.78;
    if (fila > 500 && agora - this.ultimaLimpeza > 6000) {
      this.ultimaLimpeza = agora;
      this.log('fila na TV com ' + Math.round(fila) + ' ms: limpando');
      if (this.nivel < DEGRAUS.length - 1) this.nivel++;
      this.q = this.comDegrau();
      if (this.onFlushCb) this.onFlushCb();
      return;
    }
    if (fila > 120 || atras) { this.ruim++; this.bom = 0; } else { this.ruim = 0; this.bom++; }
    if (this.ruim >= 2 && agora - this.ultimoAjuste > 3000 && this.nivel < DEGRAUS.length - 1) {
      this.nivel++; this.ruim = 0; this.ultimoAjuste = agora;
      this.aplicarDegrau();
      this.log('a TV não estava dando conta (recebe ' + Math.round(tv.fps || 0) + ' de ' + Math.round(out.fps) + ' quadros, fila ' + Math.round(fila) + ' ms): baixei pra ' + this.descricaoAjuste());
    }
  }

  // Faixa de vídeo que vai pra TV: a captura passando pelo refino (uma vez por captura).
  envio(v) {
    if (this.refino && this.refino.orig === v) {
      if (this.refino.track !== v) this.refino.track.contentHint = v.contentHint;
      return this.refino.track;
    }
    if (this.refino) this.refino.stop();
    const r = comRefino(v);
    this.refino = { orig: v, track: r.track, stop: r.stop };
    return r.track;
  }

  async handle(m) {
    const pc = this.pc;
    if (!pc) return;
    // Resposta atrasada de uma negociação antiga: ignora.
    if ((m.t === 'answer' || m.t === 'ice') && m.s != null && m.s !== this.session) return;
    if (m.t === 'answer') {
      let sdp = mexerFmtp(m.sdp, /^opus$/i, { stereo: 1, 'sprop-stereo': 1, maxaveragebitrate: 256000 });
      // Começa já com bitrate alto em vez de subir devagarinho a partir de 300 kbps.
      const kb = Math.round(this.q.br / 1000);
      sdp = mexerFmtp(sdp, /^(H264|VP8|VP9|AV1)$/i, { 'x-google-start-bitrate': Math.round(kb * 0.6), 'x-google-min-bitrate': 1000, 'x-google-max-bitrate': kb });
      await pc.setRemoteDescription({ type: 'answer', sdp });
    } else if (m.t === 'ice' && m.c) {
      const p = String(m.c.candidate || '').split(' ');
      if (p.length > 7) this.log('candidato da TV: ' + p[7] + ' ' + p[2] + ' ' + p[4] + ':' + p[5]);
      try { await pc.addIceCandidate(m.c); } catch (e) { this.log('ICE: ' + e.message); }
    } else if (m.t === 'log') {
      this.log('TV: ' + m.m);
    } else if (m.t === 'stats') {
      this.tvStats = { ...m, at: Date.now() };
    }
  }

  onData(d) {
    let m; try { m = JSON.parse(d); } catch { return; }
    if (m.t === 'ping') { try { this.dc.send(JSON.stringify({ t: 'pong', id: m.id })); } catch { } return; }
    this.onInput(m);
  }

  // Manda algo pra TV pelo canal confiável (ex: vibração do controle).
  sendTv(m) {
    if (this.dcRel && this.dcRel.readyState === 'open') { try { this.dcRel.send(JSON.stringify(m)); } catch { } }
  }

  async ajustarEnvio() {
    for (const s of this.pc.getSenders()) {
      if (!s.track) continue;
      const p = s.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      if (s.track.kind === 'video') {
        p.encodings[0].maxBitrate = this.q.br;
        p.encodings[0].maxFramerate = this.q.fps;
        p.encodings[0].networkPriority = 'high';
        p.encodings[0].priority = 'high';
        p.degradationPreference = this.q.hint === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
      } else {
        p.encodings[0].maxBitrate = 256000;
        p.encodings[0].networkPriority = 'high';
      }
      try { await s.setParameters(p); } catch (e) {
        // Alguns Chromes recusam degradationPreference: tenta de novo sem ele.
        delete p.degradationPreference;
        try { await s.setParameters(p); } catch (e2) { this.log('Ajuste de envio: ' + e2.message); }
      }
    }
  }

  async medir() {
    const pc = this.pc;
    if (!pc) return;
    let r; try { r = await pc.getStats(); } catch { return; }
    const out = { t: Date.now() };
    const codecs = {};
    r.forEach(s => { if (s.type === 'codec') codecs[s.id] = s.mimeType.split('/')[1] + (s.sdpFmtpLine && s.sdpFmtpLine.includes('640c') ? ' High' : ''); });
    r.forEach(s => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') {
        out.bytes = s.bytesSent; out.fps = s.framesPerSecond || 0; out.w = s.frameWidth; out.h = s.frameHeight;
        out.encoder = s.encoderImplementation; out.hw = s.powerEfficientEncoder; out.limit = s.qualityLimitationReason;
        out.codec = codecs[s.codecId];
        if (s.framesEncoded) out.encMs = (s.totalEncodeTime / s.framesEncoded) * 1000;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'audio') out.audioBytes = s.bytesSent;
      if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') {
        out.rtt = (s.currentRoundTripTime || 0) * 1000; out.avail = s.availableOutgoingBitrate;
      }
    });
    if (this.prev && out.bytes != null) out.mbps = ((out.bytes - this.prev.bytes) * 8) / ((out.t - this.prev.t) / 1000) / 1e6;
    this.prev = out;
    const tv = this.tvStats && Date.now() - this.tvStats.at < 4000 ? this.tvStats : null;
    if (tv) {
      out.tv = tv;
      // Estimativa da tela do PC até a tela da TV: captura + codificação + rede + espera + decodificação + exibição.
      const frame = 1000 / Math.max(15, out.fps || this.q.fps);
      out.latency = frame + (out.encMs || 8) + (out.rtt || 0) / 2 + (tv.jb || 0) + (tv.dec || 5) + 16;
      this.adaptar(out, tv);
    }
    out.ajuste = this.descricaoAjuste();
    this.onStats(out);
  }

  // Trocar a tela/janela sem renegociar.
  async replace(stream) {
    if (!this.pc) return;
    const v = stream.getVideoTracks()[0];
    if (v) {
      v.contentHint = this.q.hint;
      try { await v.applyConstraints({ width: { max: this.q.w }, height: { max: this.q.h }, frameRate: { max: this.q.fps } }); } catch { }
    }
    for (const s of this.pc.getSenders()) {
      if (s.track && s.track.kind === 'video' && v) await s.replaceTrack(this.envio(v));
    }
    this.stream = stream;
  }

  stopPeer() {
    clearInterval(this.timer); this.timer = null;
    if (this.pc) { try { this.pc.close(); } catch { } }
    this.pc = null; this.prev = null; this.tvStats = null;
  }

  stop() {
    this.stopPeer();
    if (this.refino) { this.refino.stop(); this.refino = null; }
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stream = null;
  }
}

if (typeof module !== 'undefined') module.exports = { Sender, QUALIDADES, mexerFmtp };
