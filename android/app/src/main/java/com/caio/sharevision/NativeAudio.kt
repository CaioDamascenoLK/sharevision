package com.caio.sharevision

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.Process
import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket

/**
 * Som do modo nativo (TV): recebe PCM 16 bits estéreo 48 kHz do PC pela porta 47814 e toca com o
 * AudioTrack em modo de baixa latência. Se o som começar a ficar pra trás (rede deu uma engasgada,
 * relógio da TV um pouco mais lento que o do PC), joga fora uns pedacinhos pra alcançar a imagem.
 *
 * Cada pedaço chega como: [tamanho u32][tipo u8][PCM]
 */
class NativeAudio(private val act: MainActivity) {

    companion object {
        const val PORT = 47814
        const val RATE = 48000
        const val BYTES_PER_FRAME = 4 // 2 canais x 16 bits
        const val MAX_EXCESSO_MS = 60 // atraso tolerado acima da reserva atual
        const val FOLGA_MS = 10 // folga depois de descartar o atraso acumulado
        const val COLCHAO_MS = 40
        const val COLCHAO_MAX_MS = 120
    }

    @Volatile private var running = false
    @Volatile private var conn: Socket? = null
    private var server: ServerSocket? = null
    private val lock = Object()

    fun start() {
        running = true
        Thread({ serve() }, "sv-audio").start()
    }

    fun stop() {
        running = false
        try { conn?.close() } catch (_: Exception) { }
        try { server?.close() } catch (_: Exception) { }
    }

    private fun serve() {
        while (running) {
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress(PORT))
                server = ss
                while (running) {
                    val s = ss.accept()
                    val old = conn
                    conn = s
                    try { old?.close() } catch (_: Exception) { }
                    Thread({ synchronized(lock) { play(s) } }, "sv-audio-conn").start()
                }
            } catch (e: Exception) {
                if (running) { Log.w(MainActivity.TAG, "audio server: ${e.message}"); Thread.sleep(1500) }
            }
        }
    }

    private fun track(): AudioTrack {
        val min = AudioTrack.getMinBufferSize(RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        val size = maxOf(min, RATE * BYTES_PER_FRAME * 20 / 1000) // pelo menos 20 ms
        val b = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_GAME)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build())
            .setAudioFormat(AudioFormat.Builder()
                .setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .build())
            .setBufferSizeInBytes(size)
            .setTransferMode(AudioTrack.MODE_STREAM)
        // (Sem PERFORMANCE_MODE_LOW_LATENCY: em TVs como essa MStar o buffer mínimo já é grande e o modo
        // "rápido" só faz faltar som.)
        return b.build()
    }

    private fun play(s: Socket) {
        var t: AudioTrack? = null
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            s.tcpNoDelay = true
            val inp = DataInputStream(BufferedInputStream(s.getInputStream(), 64 * 1024))
            t = track()
            var written = 0L // quadros de som escritos no AudioTrack
            // A capacidade do AudioTrack inclui a reserva. Ela não deve virar um orçamento extra
            // de atraso quando o Wi-Fi ou o relógio do PC enche a fila.
            val bufFrames = t.bufferSizeInFrames
            val colchaoInicial = minOf(bufFrames, RATE * COLCHAO_MS / 1000)
            val colchaoMax = minOf(bufFrames, RATE * COLCHAO_MAX_MS / 1000)
            var colchao = colchaoInicial
            var tocando = false
            var cabecaAoIniciar = 0L
            var pulando = false
            var pulos = 0
            var reservas = 0
            var faltas = if (Build.VERSION.SDK_INT >= 24) t.underrunCount else 0
            var faltasAviso = faltas
            var ultimaFalta = System.currentTimeMillis()
            var enxugando = false // descartando um pouquinho pra voltar a ter pouco atraso
            var enxugos = 0
            var ultimoAviso = System.currentTimeMillis()
            act.toJs("SV.log(" + JSONObject.quote("som nativo: conectado (buffer da TV ${bufFrames * 1000 / RATE} ms, reserva inicial ${colchaoInicial * 1000 / RATE} ms)") + ")")
            while (running && conn === s) {
                val len = inp.readInt()
                inp.readUnsignedByte()
                if (len <= 0 || len > 1 shl 20 || len % BYTES_PER_FRAME != 0) throw IllegalStateException("pedaço de som inválido ($len)")
                val data = ByteArray(len)
                inp.readFully(data)
                val cabeca = t.playbackHeadPosition.toLong() and 0xffffffffL
                val filaTrack = written - cabeca
                val avancou = tocando && cabeca != cabecaAoIniciar
                val naFila = filaTrack + (inp.available() + len) / BYTES_PER_FRAME
                val alvoFrames = colchao + RATE * FOLGA_MS / 1000
                val maxFrames = colchao + RATE * MAX_EXCESSO_MS / 1000
                if (avancou && enxugando) {
                    if (naFila > alvoFrames) continue
                    enxugando = false; enxugos++
                }
                if (avancou) {
                    if (naFila > maxFrames) pulando = true
                    if (pulando) {
                        if (naFila > alvoFrames) continue // descarta até chegar na folga certa
                        pulando = false
                        pulos++
                    }
                }
                // Inicia antes de uma escrita que pode encher o buffer e bloquear enquanto pausado.
                if (!tocando && filaTrack + len / BYTES_PER_FRAME >= colchao) {
                    if (Build.VERSION.SDK_INT >= 31) t.setStartThresholdInFrames(colchao)
                    cabecaAoIniciar = cabeca
                    t.play()
                    tocando = true
                }
                var offset = 0
                while (offset < len && running && conn === s) {
                    val n = t.write(data, offset, len - offset)
                    check(n > 0 && n % BYTES_PER_FRAME == 0) { "AudioTrack.write retornou $n bytes" }
                    offset += n
                    written += n / BYTES_PER_FRAME
                }
                // Faltou som: pausa, junta a reserva de novo e volta (um respiro em vez de picotar sem parar).
                if (tocando && Build.VERSION.SDK_INT >= 24) {
                    val f = t.underrunCount
                    // Aumenta a reserva em 20 ms, até o limite definido acima.
                    if (f > faltas) { faltas = f; t.pause(); tocando = false; reservas++; colchao = minOf(colchaoMax, colchao + RATE * 20 / 1000); ultimaFalta = System.currentTimeMillis() }
                }
                // Ficou 15 s sem faltar som: a reserva grande não é mais necessária (ex.: o PC saiu do modo
                // econômico). Diminui 20 ms e joga fora o excesso, pra o som não ficar atrasado pra sempre.
                if (tocando && colchao > colchaoInicial && System.currentTimeMillis() - ultimaFalta > 15000) {
                    colchao = maxOf(colchaoInicial, colchao - RATE * 20 / 1000)
                    ultimaFalta = System.currentTimeMillis(); enxugando = true
                }
                val agora = System.currentTimeMillis()
                if (agora - ultimoAviso > 5000) {
                    ultimoAviso = agora
                    val f = if (Build.VERSION.SDK_INT >= 24) t.underrunCount else 0
                    if (f > faltasAviso || pulos > 0 || reservas > 0) {
                        act.sendCtl(JSONObject().put("t", "log").put("m", "som nativo: faltou som ${f - faltasAviso}x, refez a reserva ${reservas}x (agora ${colchao * 1000 / RATE} ms), pulou ${pulos}x (últimos 5 s)").toString())
                    } else if (enxugos > 0) {
                        act.sendCtl(JSONObject().put("t", "log").put("m", "som nativo: estável, reserva diminuiu pra ${colchao * 1000 / RATE} ms (menos atraso)").toString())
                    }
                    faltasAviso = f; pulos = 0; reservas = 0; enxugos = 0
                }
            }
        } catch (e: Exception) {
            Log.d(MainActivity.TAG, "som nativo: ${e.message}")
        } finally {
            try { t?.stop() } catch (_: Exception) { }
            try { t?.release() } catch (_: Exception) { }
            try { s.close() } catch (_: Exception) { }
            if (conn === s) conn = null
        }
    }
}
