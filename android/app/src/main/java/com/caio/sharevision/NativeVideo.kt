package com.caio.sharevision

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import org.json.JSONObject
import java.io.DataInputStream
import java.io.BufferedInputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Modo Jogo nativo (TV): recebe H.264 do PC pela porta 47813 e decodifica no chip de vídeo da TV
 * (MediaCodec em modo baixa latência), desenhando direto numa SurfaceView embaixo da WebView.
 *
 * Cada quadro chega como: [tamanho u32][tipo u8: 0 = SPS/PPS, 1 = quadro, 2 = quadro-chave][n° u32][H.264 Annex B]
 */
class NativeVideo(private val act: MainActivity, private val surfaceView: SurfaceView) {

    companion object {
        const val PORT = 47813
        // Combinação (decodificador + ajustes) que funcionou nesta TV: as próximas conexões começam por ela.
        @Volatile var bom: Pair<String, Int>? = null
    }

    @Volatile private var running = false
    @Volatile private var conn: Socket? = null
    private var server: ServerSocket? = null
    @Volatile private var surfaceReady = CountDownLatch(1)
    private val lock = Object()

    // estatísticas
    private val chegada = ConcurrentHashMap<Long, Long>() // pts -> quando chegou (ns)
    @Volatile private var decoded = 0
    @Volatile private var decSum = 0.0
    @Volatile private var decN = 0
    @Volatile private var received = 0
    @Volatile private var bytes = 0L
    @Volatile private var decoderName = ""
    @Volatile private var videoW = 0
    @Volatile private var videoH = 0

    init {
        surfaceView.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(h: SurfaceHolder) { surfaceReady.countDown() }
            override fun surfaceChanged(h: SurfaceHolder, f: Int, w: Int, hh: Int) {}
            override fun surfaceDestroyed(h: SurfaceHolder) { surfaceReady = CountDownLatch(1) }
        })
    }

    fun start() {
        running = true
        Thread({ serve() }, "sv-video").start()
        Thread({ statsLoop() }, "sv-video-stats").start()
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
                    Thread({ play(s) }, "sv-video-conn").start()
                }
            } catch (e: Exception) {
                if (running) { Log.w(MainActivity.TAG, "video server: ${e.message}"); Thread.sleep(1500) }
            }
        }
    }

    private fun show(on: Boolean) {
        act.runOnUiThread {
            surfaceView.visibility = if (on) View.VISIBLE else View.GONE
            act.nativeOn = on
            act.nativePage(on)
        }
    }

    // Encaixa o vídeo na tela mantendo a proporção (tarjas pretas se precisar).
    private fun fit(w: Int, h: Int) {
        act.runOnUiThread {
            val parent = surfaceView.parent as? View ?: return@runOnUiThread
            val pw = parent.width.toFloat(); val ph = parent.height.toFloat()
            if (pw <= 0 || ph <= 0 || w <= 0 || h <= 0) return@runOnUiThread
            val scale = minOf(pw / w, ph / h)
            val lp = FrameLayout.LayoutParams((w * scale).toInt(), (h * scale).toInt(), Gravity.CENTER)
            surfaceView.layoutParams = lp
        }
    }

    // Nível dos ajustes de baixa latência: 2 = tudo (Android + chaves de cada fabricante),
    // 1 = só o do Android, 0 = nenhum (decodificador no modo normal).
    private fun format(w: Int, h: Int, nivel: Int): MediaFormat {
        val f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h)
        f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 2 * 1024 * 1024)
        if (nivel >= 1) {
            if (Build.VERSION.SDK_INT >= 30) f.setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            if (Build.VERSION.SDK_INT >= 23) f.setInteger(MediaFormat.KEY_PRIORITY, 0)
        }
        if (nivel >= 2) {
            f.setInteger("vendor.low-latency.enable", 1)
            f.setInteger("vendor.qti-ext-dec-low-latency.enable", 1)
            f.setInteger("vendor.rtc-ext-dec-low-latency.enable", 1)
            f.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-req", 1)
            f.setInteger("vendor.hisi-ext-low-latency-video-dec.video-scene-for-low-latency-rdy", -1)
        }
        return f
    }

    // Decodificadores H.264 desta TV: os de hardware primeiro, sem os "seguros" (DRM) e sem Dolby Vision.
    private fun decoders(): List<String> {
        val out = ArrayList<String>()
        val soft = ArrayList<String>()
        try {
            for (ci in MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos) {
                if (ci.isEncoder) continue
                if (ci.supportedTypes.none { it.equals(MediaFormat.MIMETYPE_VIDEO_AVC, true) }) continue
                val n = ci.name
                if (n.endsWith(".secure") || "dolby" in n.lowercase()) continue
                val software = if (Build.VERSION.SDK_INT >= 29) ci.isSoftwareOnly else (n.startsWith("OMX.google.") || n.startsWith("c2.android."))
                if (software) soft.add(n) else out.add(n)
            }
        } catch (_: Exception) { }
        out.addAll(soft)
        return out
    }

    private fun createCodec(w: Int, h: Int, surface: android.view.Surface): MediaCodec {
        val tentativas = ArrayList<Pair<String, Int>>()
        bom?.let { tentativas.add(it) }
        for (d in decoders()) for (nivel in listOf(2, 1, 0)) { val t = Pair(d, nivel); if (t != bom) tentativas.add(t) }
        val erros = ArrayList<String>()
        for ((nome, nivel) in tentativas) {
            var c: MediaCodec? = null
            try {
                c = MediaCodec.createByCodecName(nome)
                c.configure(format(w, h, nivel), surface, null, 0)
                c.start()
                decoderName = nome + (if (nivel == 2) " (baixa latência)" else if (nivel == 1) " (baixa latência do Android)" else " (normal)")
                if (bom != Pair(nome, nivel)) {
                    bom = Pair(nome, nivel)
                    if (erros.isNotEmpty()) act.toJs("SV.log(" + JSONObject.quote("vídeo nativo: funcionou com $decoderName depois de ${erros.size} tentativa(s)") + ")")
                }
                return c
            } catch (e: Exception) {
                val info = if (e is MediaCodec.CodecException) " ${e.diagnosticInfo}" else ""
                erros.add("$nome/$nivel: ${e.javaClass.simpleName} ${e.message}$info")
                try { c?.release() } catch (_: Exception) { }
                Thread.sleep(60) // dá tempo do chip liberar o decodificador
            }
        }
        act.toJs("SV.log(" + JSONObject.quote("vídeo nativo: nenhum decodificador ligou. " + erros.take(4).joinToString(" | ")) + ")")
        throw IllegalStateException("nenhum decodificador H.264 ligou")
    }

    // Uma conexão por vez: a próxima só liga o decodificador depois que a anterior soltou o dela.
    private fun play(s: Socket) = synchronized(lock) { playLocked(s) }

    private fun playLocked(s: Socket) {
        var codec: MediaCodec? = null
        var outThread: Thread? = null
        try {
            s.tcpNoDelay = true
            s.receiveBufferSize = 512 * 1024
            val inp = DataInputStream(BufferedInputStream(s.getInputStream(), 256 * 1024))
            show(true)
            if (!surfaceReady.await(3, TimeUnit.SECONDS)) throw IllegalStateException("tela não ficou pronta")
            var espera = 0
            while (!surfaceView.holder.surface.isValid && espera < 30) { Thread.sleep(50); espera++ }
            var config: ByteArray? = null
            received = 0; decoded = 0; bytes = 0
            while (running && conn === s) {
                val len = inp.readInt()
                val type = inp.readUnsignedByte()
                inp.readInt() // número do quadro
                if (len < 0 || len > 8 * 1024 * 1024) throw IllegalStateException("quadro inválido ($len)")
                val data = ByteArray(len)
                inp.readFully(data)
                val now = System.nanoTime()
                if (type == 0) {
                    config = data
                    val (w, h) = Sps.size(data) ?: Pair(1920, 1080)
                    if (codec == null || w != videoW || h != videoH) {
                        // Primeira configuração ou mudou a resolução: decodificador novo.
                        outThread?.interrupt()
                        try { codec?.stop(); codec?.release() } catch (_: Exception) { }
                        videoW = w; videoH = h
                        // (Sem redimensionar a tela de vídeo aqui: mudar o tamanho com o decodificador
                        // ligado faz a TV recriar a superfície e o decodificador cai.)
                        val c = createCodec(w, h, surfaceView.holder.surface)
                        codec = c
                        outThread = Thread({ drain(c, s) }, "sv-video-out").also { it.start() }
                        act.toJs("SV.log(" + JSONObject.quote("vídeo nativo: $w×$h, decodificador $decoderName") + ")")
                    }
                    feed(codec, data, MediaCodec.BUFFER_FLAG_CODEC_CONFIG, now)
                    continue
                }
                val c = codec ?: continue // ainda sem SPS/PPS
                received++
                bytes += len
                feed(c, data, if (type == 2) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0, now)
            }
        } catch (e: Exception) {
            Log.d(MainActivity.TAG, "vídeo nativo: ${e.message}")
            if (running && conn === s) act.sendCtl(JSONObject().put("t", "log").put("m", "vídeo nativo parou na TV: ${e.javaClass.simpleName} ${e.message ?: ""}").toString())
        } finally {
            outThread?.interrupt()
            try { codec?.stop() } catch (_: Exception) { }
            try { codec?.release() } catch (_: Exception) { }
            try { s.close() } catch (_: Exception) { }
            if (conn === s) {
                conn = null
                videoW = 0; videoH = 0
                show(false)
            }
        }
    }

    private fun feed(c: MediaCodec?, data: ByteArray, flags: Int, now: Long) {
        c ?: return
        val idx = c.dequeueInputBuffer(250_000)
        if (idx < 0) return // decodificador entupido por 1/4 s: descarta
        val buf = c.getInputBuffer(idx) ?: return
        buf.clear()
        buf.put(data)
        val pts = now / 1000
        if (flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) chegada[pts] = now
        c.queueInputBuffer(idx, 0, data.size, pts, flags)
    }

    // Tira os quadros prontos e manda pra tela na hora.
    private fun drain(c: MediaCodec, s: Socket) {
        val info = MediaCodec.BufferInfo()
        try {
            while (running && conn === s && !Thread.currentThread().isInterrupted) {
                val idx = c.dequeueOutputBuffer(info, 20_000)
                if (idx >= 0) {
                    val t0 = chegada.remove(info.presentationTimeUs)
                    if (t0 != null) {
                        decSum += (System.nanoTime() - t0) / 1e6
                        decN++
                    }
                    decoded++
                    c.releaseOutputBuffer(idx, true)
                }
            }
        } catch (e: Exception) {
            Log.d(MainActivity.TAG, "saída do decodificador: ${e.message}")
        }
    }

    // Uma vez por segundo, conta pro PC como está indo (pela conexão de controle).
    private fun statsLoop() {
        var lastDec = 0; var lastRec = 0; var lastBytes = 0L; var lastT = System.nanoTime()
        while (running) {
            try { Thread.sleep(1000) } catch (_: InterruptedException) { return }
            if (conn == null) { lastDec = 0; lastRec = 0; lastBytes = 0; continue }
            val now = System.nanoTime()
            val dt = (now - lastT) / 1e9
            lastT = now
            val fps = (decoded - lastDec) / dt
            val rfps = (received - lastRec) / dt
            val mbps = (bytes - lastBytes) * 8 / dt / 1e6
            lastDec = decoded; lastRec = received; lastBytes = bytes
            val dec = if (decN > 0) decSum / decN else 0.0
            decSum = 0.0; decN = 0
            if (chegada.size > 120) chegada.clear() // quadros que o decodificador descartou
            val j = JSONObject().put("t", "nst").put("fps", fps).put("rfps", rfps).put("dec", dec)
                .put("mbps", mbps).put("decoder", decoderName).put("w", videoW).put("h", videoH)
            act.sendCtl(j.toString())
            act.toJs("SV.nativeStats(" + j.toString() + ")")
        }
    }
}

/** Lê largura e altura do SPS do H.264 (pra configurar o decodificador com o tamanho certo). */
object Sps {
    private class Bits(val b: ByteArray) {
        var pos = 0
        fun bit(): Int { val v = (b[pos shr 3].toInt() shr (7 - (pos and 7))) and 1; pos++; return v }
        fun bits(n: Int): Int { var v = 0; repeat(n) { v = (v shl 1) or bit() }; return v }
        fun ue(): Int { var z = 0; while (bit() == 0 && z < 32) z++; return ((1 shl z) - 1) + bits(z) }
        fun se(): Int { val v = ue(); return if (v and 1 == 1) (v + 1) / 2 else -(v / 2) }
    }

    fun size(annexB: ByteArray): Pair<Int, Int>? {
        try {
            // acha o NAL tipo 7 (SPS)
            var i = 0
            while (i + 4 < annexB.size) {
                if (annexB[i].toInt() == 0 && annexB[i + 1].toInt() == 0 && annexB[i + 2].toInt() == 1 && (annexB[i + 3].toInt() and 0x1f) == 7) {
                    var end = i + 4
                    while (end + 2 < annexB.size && !(annexB[end].toInt() == 0 && annexB[end + 1].toInt() == 0 && (annexB[end + 2].toInt() == 1 || annexB[end + 2].toInt() == 0))) end++
                    if (end + 2 >= annexB.size) end = annexB.size
                    // remove bytes de prevenção (00 00 03)
                    val raw = ArrayList<Byte>()
                    var z = 0
                    for (k in i + 4 until end) {
                        val v = annexB[k]
                        if (z >= 2 && v.toInt() == 3) { z = 0; continue }
                        z = if (v.toInt() == 0) z + 1 else 0
                        raw.add(v)
                    }
                    return parse(Bits(raw.toByteArray()))
                }
                i++
            }
        } catch (_: Exception) { }
        return null
    }

    private fun parse(r: Bits): Pair<Int, Int> {
        val profile = r.bits(8); r.bits(8); r.bits(8)
        r.ue()
        var chroma = 1
        if (profile in listOf(100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135)) {
            chroma = r.ue()
            if (chroma == 3) r.bit()
            r.ue(); r.ue(); r.bit()
            if (r.bit() == 1) {
                for (k in 0 until (if (chroma != 3) 8 else 12)) {
                    if (r.bit() == 1) {
                        var last = 8; var next = 8
                        for (j in 0 until (if (k < 6) 16 else 64)) {
                            if (next != 0) next = (last + r.se() + 256) % 256
                            last = if (next == 0) last else next
                        }
                    }
                }
            }
        }
        r.ue()
        val poc = r.ue()
        if (poc == 0) r.ue()
        else if (poc == 1) { r.bit(); r.se(); r.se(); val n = r.ue(); repeat(n) { r.se() } }
        r.ue(); r.bit()
        val wMbs = r.ue() + 1
        val hMapUnits = r.ue() + 1
        val frameMbsOnly = r.bit()
        if (frameMbsOnly == 0) r.bit()
        r.bit()
        var w = wMbs * 16
        var h = (2 - frameMbsOnly) * hMapUnits * 16
        if (r.bit() == 1) {
            val l = r.ue(); val rr = r.ue(); val t = r.ue(); val b = r.ue()
            val cx = if (chroma == 0) 1 else 2
            val cy = (if (chroma == 1) 2 else 1) * (2 - frameMbsOnly)
            w -= (l + rr) * cx
            h -= (t + b) * cy
        }
        return Pair(w, h)
    }
}
