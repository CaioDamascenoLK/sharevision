// Roda no GitHub Actions (Windows): baixa o FFmpeg do jeito que o app baixa e tenta capturar a tela
// com ddagrab por 3 s, lendo os quadros com o mesmo leitor do app. A máquina do CI não tem placa
// NVIDIA, então o NVENC falha e ele cai no x264 (o que já testa a captura e a troca de encoder).
const { NativeStream } = require('../native');
const net = require('net');
const path = require('path');
const os = require('os');

const dir = path.join(os.tmpdir(), 'sv-teste');
let frames = 0, cfg = 0, buf = Buffer.alloc(0);
const srv = net.createServer(s => {
  s.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 9) { const len = buf.readUInt32BE(0); if (buf.length < 9 + len) break; if (buf[4]) frames++; else cfg++; buf = buf.subarray(9 + len); }
  });
}).listen(47813, async () => {
  const ns = new NativeStream(dir);
  ns.on('log', m => console.log('::notice::' + m));
  ns.on('state', s => { if (s.s !== 'ffmpeg' || s.etapa !== 'baixando') console.log('::notice::estado ' + JSON.stringify(s)); });
  await ns.start({ ip: '127.0.0.1', idx: 0, q: { fps: 60, br: 10e6, h: 720 }, screenH: 1080 });
  await new Promise(r => setTimeout(r, 15000)); // tempo pra tentar os encoders (NVENC, AMF, QSV falham aqui) e capturar
  (() => {
    ns.stop(); srv.close();
    console.log(`resultado: ${cfg} configurações, ${frames} quadros`);
    if (!frames) { console.log('::warning::captura nativa não gerou quadros no CI'); process.exitCode = 1; }
    else console.log('::notice::captura nativa ok: ' + frames + ' quadros em 3 s');
  })();
});
