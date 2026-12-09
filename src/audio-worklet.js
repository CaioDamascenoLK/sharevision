// Pega o som do PC (que chega pelo getDisplayMedia) e corta em pedaços de 10 ms de PCM 16 bits
// estéreo a 48 kHz, prontos pra ir pra TV sem compressão (1,5 Mbps: nada pra uma rede de casa).
class SvPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = 480; // 10 ms a 48 kHz
    this.buf = new Int16Array(this.frames * 2);
    this.n = 0;
    // Canal direto pro processo principal do app (não passa pela janela, que fica lenta quando
    // minimizada). Até ele chegar, manda pela janela mesmo.
    this.out = null;
    this.port.onmessage = e => { if (e.data && e.data.porta) this.out = e.data.porta; };
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const l = inp[0], r = inp[1] || inp[0];
    for (let i = 0; i < l.length; i++) {
      const a = Math.max(-1, Math.min(1, l[i])), b = Math.max(-1, Math.min(1, r[i]));
      this.buf[this.n * 2] = a < 0 ? a * 0x8000 : a * 0x7fff;
      this.buf[this.n * 2 + 1] = b < 0 ? b * 0x8000 : b * 0x7fff;
      if (++this.n === this.frames) {
        // (Pro canal direto vai uma cópia: ele não aceita transferir a memória.)
        if (this.out) this.out.postMessage(this.buf);
        else { this.port.postMessage(this.buf.buffer, [this.buf.buffer]); this.buf = new Int16Array(this.frames * 2); }
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('sv-pcm', SvPcm);
