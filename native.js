// Modo Jogo nativo (PC): FFmpeg captura a tela direto da placa de vídeo (ddagrab, Desktop Duplication),
// codifica em H.264 no encoder de hardware (NVENC / AMF / Quick Sync, ou x264 se não tiver) ajustado
// pro menor atraso, e cada quadro vai pra TV por uma conexão TCP própria (porta 47813) assim que fica pronto.
//
// O FFmpeg sai em FLV porque cada "tag" do FLV é exatamente um quadro com tamanho no cabeçalho: dá pra
// mandar o quadro na hora, sem esperar o próximo pra saber onde este terminou.
//
// Quadro mandado pra TV: [tamanho u32][tipo u8: 0 = configuração (SPS/PPS), 1 = quadro, 2 = quadro-chave][n° u32][H.264 Annex B]
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const net = require('net');
const fs = require('fs');
const path = require('path');

const PORT_VIDEO = 47813;
const PORT_AUDIO = 47814;
const START = Buffer.from([0, 0, 0, 1]);

// ---------- FLV -> quadros H.264 ----------
class FlvFrames {
  constructor(onConfig, onFrame) {
    this.onConfig = onConfig; this.onFrame = onFrame;
    this.buf = Buffer.alloc(0); this.header = false; this.nalLen = 4;
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (!this.header) {
      if (this.buf.length < 13) return;
      if (this.buf.toString('latin1', 0, 3) !== 'FLV') throw new Error('saída do FFmpeg não é FLV');
      const hlen = this.buf.readUInt32BE(5);
      this.buf = this.buf.subarray(hlen + 4);
      this.header = true;
    }
    let off = 0;
    while (this.buf.length - off >= 11) {
      const type = this.buf[off];
      const size = this.buf.readUIntBE(off + 1, 3);
      if (this.buf.length - off < 11 + size + 4) break;
      if (type === 9) this.video(this.buf.subarray(off + 11, off + 11 + size));
      off += 11 + size + 4;
    }
    this.buf = off ? Buffer.from(this.buf.subarray(off)) : this.buf;
  }
  video(d) {
    if (d.length < 5 || (d[0] & 0x0f) !== 7) return; // 7 = AVC
    const key = (d[0] >> 4) === 1;
    const pkt = d[1];
    const p = d.subarray(5);
    if (pkt === 0) {
      // AVCDecoderConfigurationRecord: tira SPS e PPS
      this.nalLen = (p[4] & 3) + 1;
      const parts = [];
      let o = 5;
      const nSps = p[o++] & 0x1f;
      for (let i = 0; i < nSps; i++) { const l = p.readUInt16BE(o); o += 2; parts.push(START, p.subarray(o, o + l)); o += l; }
      const nPps = p[o++];
      for (let i = 0; i < nPps; i++) { const l = p.readUInt16BE(o); o += 2; parts.push(START, p.subarray(o, o + l)); o += l; }
      this.onConfig(Buffer.concat(parts));
    } else if (pkt === 1) {
      // NALs com tamanho na frente -> com código de início (Annex B), que é o que o Android quer
      const parts = [];
      let o = 0;
      while (o + this.nalLen <= p.length) {
        const l = p.readUIntBE(o, this.nalLen); o += this.nalLen;
        parts.push(START, p.subarray(o, o + l)); o += l;
      }
      if (parts.length) this.onFrame(Buffer.concat(parts), key);
    }
  }
}

// ---------- jeitos de capturar + codificar, do melhor pro mais simples ----------
// cap 'dda' = Desktop Duplication (quadro fica na placa de vídeo, o mais rápido)
// cap 'gdi' = captura antiga do Windows (plano B quando a outra não abre)
// down = o quadro precisa vir pra memória (encoder em outra placa, ou de software)
function encoders(q) {
  const br = Math.round(q.br / 1000) + 'k';
  const buf = Math.round(q.br / q.fps * 2 / 1000) + 'k'; // ~2 quadros de folga: quadros de tamanho parecido, sem picos
  const comum = ['-g', String(q.fps * 2), '-bf', '0']; // quadro-chave a cada 2 s: se algo se perder, a imagem se recupera rápido
  const nvenc = ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-delay', '0',
    '-rc', 'cbr', '-b:v', br, '-maxrate', br, '-bufsize', buf, '-profile:v', 'high', '-forced-idr', '1', ...comum];
  const amf = ['-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-quality', 'speed', '-rc', 'cbr', '-b:v', br, '-maxrate', br, '-bufsize', buf, ...comum];
  const qsv = ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-async_depth', '1', '-b:v', br, '-maxrate', br, '-bufsize', buf, ...comum];
  const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-b:v', br, '-maxrate', br, '-bufsize', buf, ...comum];
  return [
    { id: 'nvenc', cap: 'dda', nome: 'placa NVIDIA (NVENC)', args: nvenc },
    { id: 'amf', cap: 'dda', nome: 'placa AMD (AMF)', args: amf },
    // Notebook com duas placas: a tela está numa e o NVENC na outra, então o quadro passa pela memória.
    { id: 'nvenc-mem', cap: 'dda', down: 'nv12', nome: 'placa NVIDIA (NVENC, via memória)', args: nvenc },
    { id: 'qsv', cap: 'dda', down: 'nv12', nome: 'Intel Quick Sync', args: qsv },
    { id: 'x264', cap: 'dda', down: 'yuv420p', nome: 'processador (x264)', args: x264 },
    { id: 'gdi-nvenc', cap: 'gdi', down: 'nv12', nome: 'placa NVIDIA (NVENC, captura antiga)', args: nvenc },
    { id: 'gdi-amf', cap: 'gdi', down: 'nv12', nome: 'placa AMD (AMF, captura antiga)', args: amf },
    { id: 'gdi-x264', cap: 'gdi', down: 'yuv420p', nome: 'processador (x264, captura antiga)', args: x264 },
  ];
}

function ffmpegArgs(enc, o) {
  const precisaReduzir = o.screenH && o.q.h && o.q.h < o.screenH;
  const f = [];
  if (enc.down || precisaReduzir) {
    // Quadro da placa (dda) precisa descer pra memória antes de filtro de software.
    if (enc.cap === 'dda' && !o.input) f.push('hwdownload', 'format=bgra');
    if (precisaReduzir) f.push(`scale=-2:${o.q.h}:flags=fast_bilinear`);
    if (enc.down) f.push('format=' + enc.down);
  }
  const a = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', 'nobuffer'];
  const dda = `ddagrab=output_idx=${o.idx}:framerate=${o.q.fps}:draw_mouse=1`;
  if (o.input) { a.push(...o.input); if (f.length) a.push('-vf', f.join(',')); }
  else if (enc.cap === 'gdi') { a.push('-f', 'gdigrab', '-framerate', String(o.q.fps), '-draw_mouse', '1', '-i', 'desktop'); if (f.length) a.push('-vf', f.join(',')); }
  else if (o.adapter > 0) {
    // Tela ligada em outra placa de vídeo (ou o monitor virtual): a captura roda naquela placa.
    a.push('-init_hw_device', `d3d11va=dd:${o.adapter}`, '-filter_hw_device', 'dd', '-filter_complex', [dda, ...f].join(',') + '[v]', '-map', '[v]');
  } else {
    a.push('-f', 'lavfi', '-i', dda);
    if (f.length) a.push('-vf', f.join(','));
  }
  a.push(...enc.args, '-an', '-flush_packets', '1', '-f', 'flv', '-flvflags', 'no_duration_filesize', 'pipe:1');
  return a;
}

// ---------- baixar o FFmpeg (uma vez) ----------
// Um download só por vez: quem chegar depois (ex.: clicou em Transmitir no meio do download em
// segundo plano) espera o mesmo e recebe o mesmo andamento.
let baixando = null;
const ouvintes = new Set();
function ensureFfmpeg(userData, onProgress) {
  const exe = path.join(userData, 'ffmpeg', 'ffmpeg.exe');
  if (fs.existsSync(exe)) return Promise.resolve(exe);
  if (onProgress) ouvintes.add(onProgress);
  if (!baixando) {
    baixando = baixarFfmpeg(userData, p => { for (const f of ouvintes) { try { f(p); } catch { } } })
      .finally(() => { baixando = null; ouvintes.clear(); });
  }
  return baixando;
}

async function baixarFfmpeg(userData, onProgress) {
  const dir = path.join(userData, 'ffmpeg');
  const exe = path.join(dir, 'ffmpeg.exe');
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(dir, { recursive: true });
  onProgress({ s: 'procurando' });
  const rel = await (await fetch('https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest', { headers: { 'User-Agent': 'ShareVision' } })).json();
  const assets = rel.assets || [];
  const a = assets.find(x => /^ffmpeg-n\d+\.\d+-latest-win64-gpl-\d+\.\d+\.zip$/.test(x.name))
    || assets.find(x => x.name === 'ffmpeg-master-latest-win64-gpl.zip');
  if (!a) throw new Error('não achei o FFmpeg pra baixar');
  const zip = path.join(dir, 'ffmpeg.zip');
  const res = await fetch(a.browser_download_url, { headers: { 'User-Agent': 'ShareVision' } });
  if (!res.ok) throw new Error('download do FFmpeg falhou (' + res.status + ')');
  const total = +res.headers.get('content-length') || a.size || 0;
  const out = fs.createWriteStream(zip);
  let done = 0, last = -1;
  const reader = res.body.getReader();
  for (;;) {
    const { value, done: fim } = await reader.read();
    if (fim) break;
    done += value.length;
    if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
    const pct = total ? Math.floor(done * 100 / total) : 0;
    if (pct !== last) { last = pct; onProgress({ s: 'baixando', p: pct, mb: Math.round(total / 1e6) }); }
  }
  await new Promise((r, j) => out.end(e => e ? j(e) : r()));
  onProgress({ s: 'extraindo' });
  // O tar do Windows 10+ abre zip: tira só o ffmpeg.exe.
  const pasta = a.name.replace(/\.zip$/, '');
  // Usa o tar do próprio Windows (System32): o do Git, se estiver no PATH, entende "C:" como servidor.
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const tar = fs.existsSync(sysTar) ? sysTar : 'tar';
  await new Promise((r, j) => execFile(tar, ['-xf', zip, '-C', dir, '--strip-components', '2', `${pasta}/bin/ffmpeg.exe`], { windowsHide: true },
    e => e ? j(new Error('não consegui extrair o FFmpeg: ' + e.message)) : r()));
  try { fs.unlinkSync(zip); } catch { }
  if (!fs.existsSync(exe)) throw new Error('o FFmpeg não apareceu depois de extrair');
  return exe;
}

// ---------- a transmissão ----------
class NativeStream extends EventEmitter {
  constructor(userData) {
    super();
    this.userData = userData;
    this.on('error', () => { });
    this.encoderOk = {}; // encoder que funcionou, por placa de vídeo (o monitor virtual pode estar noutra)
    this.reset();
  }
  reset() {
    this.active = false; this.ff = null; this.sock = null; this.asock = null; this.opts = null;
    this.seq = 0; this.config = null; this.sent = 0; this.bytes = 0; this.prev = null;
    this.queueSince = 0; this.tv = null; this.rtt = null; clearInterval(this.timer); this.timer = null;
  }

  async start(opts) {
    this.stop();
    const generation = this.gen;
    this.active = true;
    this.opts = opts;
    this.br = opts.q.br;
    try {
      const exe = opts.ffmpeg || await ensureFfmpeg(this.userData, p => this.emit('state', { s: 'ffmpeg', etapa: p.s, p: p.p, mb: p.mb }));
      if (this.gen !== generation) return;
      this.exe = exe;
    } catch (e) {
      if (this.gen !== generation) return;
      this.emit('state', { s: 'erro', m: e.message });
      this.active = false;
      return;
    }
    if (!this.active) return;
    this.connect();
    this.connectAudio();
    this.timer = setInterval(() => this.medir(), 1000);
  }

  connect() {
    const o = this.opts;
    const s = net.connect({ host: o.ip, port: PORT_VIDEO });
    s.setNoDelay(true);
    this.sock = s;
    s.on('connect', () => {
      if (this.sock !== s) return;
      this.emit('log', 'vídeo nativo: conectado na TV');
      this.runFfmpeg();
    });
    s.on('error', e => { if (this.sock === s) this.emit('log', 'vídeo nativo: conexão com a TV: ' + e.code); });
    s.on('close', () => {
      if (this.sock !== s) return;
      this.sock = null;
      this.killFf();
      const g = this.gen;
      if (this.active) { this.emit('state', { s: 'reconectando' }); setTimeout(() => { if (this.gen === g && this.active && !this.sock) this.connect(); }, 1500); }
    });
  }

  async runFfmpeg(lista) {
    if (!this.active || !this.sock) return;
    // Nunca dois FFmpeg ao mesmo tempo: os quadros dos dois se misturariam no mesmo cano.
    this.killFf();
    const g = this.gen;
    const q = { ...this.opts.q, br: this.br };
    const todos = encoders(q).filter(e => !this.opts.only || this.opts.only.includes(e.id));
    if (!lista) this.erros = [];
    const okAqui = this.encoderOk[this.opts.adapter || 0];
    if (!lista && !okAqui && this.opts.adapter > 0) {
      // Tela noutra placa (ex.: monitor virtual): o quadro precisa passar pela memória pro NVENC.
      const mem = todos.find(e => e.id === 'nvenc-mem');
      lista = mem ? [mem, ...todos.filter(e => e !== mem)] : todos;
    }
    lista = lista || (okAqui ? [todos.find(e => e.id === okAqui), ...todos.filter(e => e.id !== okAqui)].filter(Boolean) : todos);
    const enc = lista[0];
    if (!enc) { this.emit('state', { s: 'erro', m: 'nenhum jeito de capturar funcionou (veja o Registro)' }); return; }
    const args = ffmpegArgs(enc, { idx: this.opts.idx, adapter: this.opts.adapter || 0, q, screenH: this.opts.screenH, input: this.opts.input });
    this.emit('log', 'vídeo nativo: ' + enc.nome + ', ' + (q.h || 'resolução da tela') + 'p ' + q.fps + ' fps, ' + (q.br / 1e6).toFixed(0) + ' Mbps');
    const ff = spawn(this.exe, args, { windowsHide: true });
    this.ff = ff;
    this.encName = enc.nome;
    this.config = null;
    let gotFrame = false, errText = '';
    const t0 = Date.now();
    const flv = new FlvFrames(
      cfg => { this.config = cfg; this.send(0, cfg); },
      (frame, key) => {
        if (!gotFrame) { gotFrame = true; this.encoderOk[this.opts.adapter || 0] = enc.id; this.emit('state', { s: 'ao-vivo', enc: enc.nome }); }
        this.send(key ? 2 : 1, frame);
      });
    ff.stdout.on('data', d => { try { flv.push(d); } catch (e) { this.emit('log', 'vídeo nativo: ' + e.message); ff.kill(); } });
    ff.stderr.on('data', d => { errText += d.toString(); if (errText.length > 4000) errText = errText.slice(-4000); });
    ff.on('exit', code => {
      if (this.ff !== ff) return;
      this.ff = null;
      if (!this.active || !this.sock) return;
      const msg = errText.trim().split('\n').slice(-2).join(' | ');
      if (this.gen !== g) return;
      // 887a0026 = DXGI_ERROR_ACCESS_LOST: o Windows mudou as telas (monitor ligou/desligou, janela de
      // administrador, jogo em tela cheia). Normal: é só recomeçar a captura na hora.
      const mudouTela = /887a0026/i.test(msg);
      if (!gotFrame && !mudouTela && Date.now() - t0 < 8000) {
        // Esse encoder não existe nesta máquina: tenta o próximo.
        this.emit('log', 'vídeo nativo: ' + enc.nome + ' não funcionou (' + (msg || 'código ' + code) + ')');
        this.runFfmpeg(lista.slice(1));
      } else {
        this.emit('log', mudouTela ? 'vídeo nativo: o Windows mudou as telas, recomeçando a captura' : 'vídeo nativo: FFmpeg parou (' + (msg || 'código ' + code) + '), reiniciando');
        setTimeout(() => { if (this.gen === g) this.runFfmpeg(gotFrame ? undefined : lista); }, mudouTela ? 300 : 800);
      }
    });
  }

  // Som: conexão própria (porta 47814), PCM cru em pedaços de 10 ms vindos da janela.
  connectAudio() {
    if (!this.active || this.asock) return;
    const s = net.connect({ host: this.opts.ip, port: PORT_AUDIO });
    s.setNoDelay(true);
    this.asock = s;
    s.on('connect', () => { if (this.asock === s) this.emit('log', 'som nativo: conectado na TV'); });
    s.on('error', () => { });
    s.on('close', () => {
      if (this.asock !== s) return;
      this.asock = null;
      const g = this.gen;
      if (this.active) setTimeout(() => { if (this.gen === g) this.connectAudio(); }, 2000);
    });
  }

  sendAudio(pcm) {
    const s = this.asock;
    if (!s || s.destroyed || s.connecting) return;
    // Rede travou de verdade (mais de 300 ms parado): aí é melhor perder um pouco de som do que
    // deixar ele ficar pra trás da imagem. Engasgadinha curta do Wi-Fi não descarta nada.
    if (s.writableLength > 48000 * 4 * 0.3) { this.audioDrops = (this.audioDrops || 0) + 1; return; }
    const h = Buffer.alloc(5);
    h.writeUInt32BE(pcm.length, 0);
    h[4] = 1;
    s.write(Buffer.concat([h, pcm]));
  }

  send(type, payload) {
    const s = this.sock;
    if (!s || s.destroyed) return;
    const h = Buffer.alloc(9);
    h.writeUInt32BE(payload.length, 0);
    h[4] = type;
    h.writeUInt32BE(this.seq++ >>> 0, 5);
    s.write(h);
    s.write(payload);
    if (type) { this.sent++; this.bytes += payload.length; }
  }

  // Chamado pelo main quando a TV manda as estatísticas dela (pela conexão de controle).
  tvStats(m) { this.tv = { ...m, at: Date.now() }; }
  setRtt(ms) { this.rtt = ms; }

  medir() {
    if (!this.active) return;
    const now = Date.now();
    const out = { fps: 0, mbps: 0, enc: this.encName, queue: 0 };
    if (this.prev) {
      const dt = (now - this.prev.t) / 1000;
      out.fps = (this.sent - this.prev.sent) / dt;
      out.mbps = (this.bytes - this.prev.bytes) * 8 / dt / 1e6;
    }
    this.prev = { t: now, sent: this.sent, bytes: this.bytes };
    const q = this.sock ? this.sock.writableLength : 0;
    out.queue = q;
    // Rede não dá conta da banda: quadros acumulando pra sair do PC. Baixa a banda e recomeça o FFmpeg.
    const limite = Math.max(300000, this.br / 8 / this.opts.q.fps * 8);
    if (q > limite) {
      if (!this.queueSince) this.queueSince = now;
      if (now - this.queueSince > 2500 && this.br > 3e6) {
        this.br = Math.round(this.br * 0.7);
        this.queueSince = 0;
        this.emit('log', 'vídeo nativo: a rede não estava dando conta, baixei pra ' + (this.br / 1e6).toFixed(1) + ' Mbps');
        this.killFf();
        this.sock.destroy(); // conexão nova = fila zerada
      }
    } else this.queueSince = 0;
    out.br = this.br;
    out.rtt = this.rtt;
    if (this.audioDrops) {
      this.audioDropsAcc = (this.audioDropsAcc || 0) + this.audioDrops; this.audioDrops = 0;
    }
    if (this.audioDropsAcc && (!this.lastDropLog || now - this.lastDropLog > 5000)) {
      this.emit('log', 'som nativo: ' + this.audioDropsAcc + ' pedaço(s) de 10 ms descartados no PC (rede travou)');
      this.audioDropsAcc = 0; this.lastDropLog = now;
    }
    const tv = this.tv && now - this.tv.at < 4000 ? this.tv : null;
    if (tv) {
      out.tv = tv;
      const fps = this.opts.q.fps;
      // Tela do PC -> TV: captura (meio quadro em média) + codificação + envio + rede + decodificação + exibição
      const envio = (this.br / 8 / fps) / (150e6 / 8) * 1000; // um quadro num Wi-Fi 5 GHz razoável (~150 Mbps reais)
      out.latency = 1000 / fps / 2 + 4 + envio + (this.rtt || 4) / 2 + q / Math.max(this.br / 8, 1) * 1000 + (tv.dec || 8) + 1000 / fps / 2;
    }
    this.emit('stats', out);
  }

  killFf() { if (this.ff) { const f = this.ff; this.ff = null; try { f.kill(); } catch { } } }

  stop() {
    const was = this.active;
    this.active = false;
    this.gen = (this.gen || 0) + 1;
    this.killFf();
    if (this.sock) { const s = this.sock; this.sock = null; try { s.destroy(); } catch { } }
    if (this.asock) { const s = this.asock; this.asock = null; try { s.destroy(); } catch { } }
    clearInterval(this.timer);
    const enc = this.encoderOk, exe = this.exe;
    this.reset();
    this.encoderOk = enc; this.exe = exe;
    if (was) this.emit('state', { s: 'parado' });
  }
}

module.exports = { NativeStream, FlvFrames, ffmpegArgs, encoders, ensureFfmpeg, PORT_VIDEO };
