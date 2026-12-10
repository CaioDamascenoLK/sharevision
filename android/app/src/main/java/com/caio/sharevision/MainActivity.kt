package com.caio.sharevision

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.hardware.input.InputManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.os.VibrationEffect
import android.os.Vibrator
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceView
import android.view.ViewGroup
import android.widget.FrameLayout
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Tela única do app da TV.
 *
 * - Responde quem procura TVs na rede (UDP 47810).
 * - Aceita a conexão de sinalização do PC (TCP 47812, uma linha JSON por mensagem)
 *   e repassa cada linha pro receptor WebRTC que roda na WebView (assets/receiver.js).
 * - O vídeo em si vai direto do PC pra WebView por WebRTC e é decodificado pelo chip da TV.
 */
class MainActivity : Activity() {

    companion object {
        const val TAG = "ShareVision"
        const val PORT_FIND = 47810
        const val PORT_SIG = 47812
        var current: MainActivity? = null
    }

    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private lateinit var video: NativeVideo
    private lateinit var audio: NativeAudio
    @Volatile var nativeOn = false
        set(v) { field = v; if (v) streaming = true }
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    private val writer = Executors.newSingleThreadExecutor()

    @Volatile private var client: Socket? = null
    private val clientLock = Any()
    @Volatile private var server: ServerSocket? = null
    @Volatile private var udp: DatagramSocket? = null
    @Volatile private var running = false
    private var multicastLock: WifiManager.MulticastLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var pageReady = false
    private var inForeground = false
    private var pauseResumeClient: Socket? = null

    // ---- controles (gamepads) pareados na TV ----
    @Volatile private var streaming = false
    private val slots = HashMap<Int, Int>() // id do aparelho -> controle 0..3 (só na thread principal)
    private class Pad {
        var btn = 0; var hat = 0; var lx = 0; var ly = 0; var rx = 0; var ry = 0
        var lt = 0; var rt = 0; var ltDig = false; var rtDig = false; var dirty = false
        var loggedButton = false; var loggedAxes = false
    }
    private val pads = Array(4) { Pad() }
    private var flushPosted = false
    private val vibrando = BooleanArray(4)

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or WindowManager.LayoutParams.FLAG_FULLSCREEN)
        // Pede pra TV entrar no modo jogo (ALLM): desliga o pós-processamento de imagem,
        // que sozinho pode somar 50 a 100 ms de atraso.
        if (Build.VERSION.SDK_INT >= 30) {
            window.attributes = window.attributes.apply { preferMinimalPostProcessing = true }
        }

        WebView.setWebContentsDebuggingEnabled(true) // chrome://inspect pelo PC, pra depurar
        web = criarWeb()
        // Vídeo nativo numa SurfaceView embaixo; a página (WebView transparente) por cima, pros avisos.
        root = FrameLayout(this)
        root.setBackgroundColor(0xFF000000.toInt())
        val surface = SurfaceView(this)
        surface.visibility = View.GONE
        root.addView(surface, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web.setBackgroundColor(0)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        video = NativeVideo(this, surface)
        video.start()
        audio = NativeAudio(this)
        audio.start()
        hideSystemUi()
        web.loadUrl("file:///android_asset/receiver.html")
        web.requestFocus()

        startNetwork()
        watchPads()
        main.postDelayed({ Updater.check(this) }, 4000)
    }

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    private fun criarWeb(): WebView {
        val w = WebView(this)
        w.setBackgroundColor(0)
        w.isFocusable = true
        w.isFocusableInTouchMode = true
        with(w.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
        }
        w.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                pageReady = true
                // Página nova (por ex. depois de ser recriada): já entra no modo do vídeo nativo se ele estiver rodando.
                if (nativeOn) view?.evaluateJavascript("SV.nativeVideo(true)", null)
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                // O Android matou a página (TV com pouca memória). Recria SÓ a página: vídeo, som,
                // controle e a conexão com o PC continuam de pé.
                Log.w(TAG, "WebView caiu, recriando só a página")
                main.post { trocarWeb() }
                return true
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                Log.d(TAG, "js: ${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }

            // Sem isso a WebView mostra um ícone cinza de "play" antes do vídeo começar.
            override fun getDefaultVideoPoster(): Bitmap =
                Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
        }
        w.addJavascriptInterface(Bridge(), "Android")
        return w
    }

    private fun trocarWeb() {
        if (isDestroyed) return
        val velha = web
        val idx = root.indexOfChild(velha)
        root.removeView(velha)
        try { velha.destroy() } catch (_: Exception) { }
        pageReady = false
        web = criarWeb()
        root.addView(web, if (idx >= 0) idx else root.childCount, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web.loadUrl("file:///android_asset/receiver.html")
        web.requestFocus()
        sendCtl(JSONObject().put("t", "log").put("m", "a TV ficou sem memória e recriou a página (vídeo e som seguiram)").toString())
    }

    @Suppress("DEPRECATION")
    private fun hideSystemUi() {
        window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemUi()
    }

    // ---------- ponte com o JavaScript ----------

    fun toJs(code: String) {
        main.post { if (!isDestroyed) try { web.evaluateJavascript(code, null) } catch (_: Exception) { } }
    }

    // Vídeo nativo começou/parou. A página (tela de espera) fica por cima do vídeo e o JavaScript
    // dela pode estar travado pelo WebRTC por uns segundos: esconde a página na hora e só mostra
    // de novo quando ela já tiver se ajeitado pro modo nativo.
    // (Não dá pra esconder a WebView aqui: com ela invisível, a TV para de rodar a página até
    // alguém apertar um botão, e aí tudo trava junto.)
    fun nativePage(on: Boolean) {
        try { web.evaluateJavascript("SV.nativeVideo($on)", null) } catch (_: Exception) { }
    }

    // Manda uma linha JSON pro PC pela conexão de controle (a mesma da sinalização).
    fun sendCtl(msg: String) {
        val s = client ?: return
        sendCtl(s, msg)
    }

    private fun sendCtl(s: Socket, msg: String) {
        writer.execute {
            if (client !== s) return@execute
            try {
                val out = s.getOutputStream()
                out.write((msg + "\n").toByteArray(Charsets.UTF_8))
                out.flush()
            } catch (e: Exception) {
                Log.w(TAG, "envio falhou: ${e.message}")
            }
        }
    }

    inner class Bridge {
        @JavascriptInterface
        fun send(msg: String) {
            sendCtl(msg)
        }

        @JavascriptInterface
        fun info(): String = info().toString()

        @JavascriptInterface
        fun log(m: String) {
            Log.d(TAG, "js: $m")
        }

        @JavascriptInterface
        fun setStreaming(on: Boolean) {
            streaming = on || nativeOn
        }

        @JavascriptInterface
        fun rumble(i: Int, large: Int, small: Int) {
            main.post { vibrate(i, large, small) }
        }

        @JavascriptInterface
        fun installUpdate() {
            Updater.installLatest(this@MainActivity)
        }
    }

    // ---------- rede ----------

    private fun installId(): String {
        val p = getSharedPreferences("sv", Context.MODE_PRIVATE)
        return p.getString("id", null) ?: UUID.randomUUID().toString().also { p.edit().putString("id", it).apply() }
    }

    private fun deviceName(): String {
        val n = try {
            Settings.Global.getString(contentResolver, "device_name")
        } catch (e: Exception) {
            null
        }
        return if (n.isNullOrBlank()) "${Build.MANUFACTURER} ${Build.MODEL}".trim() else n
    }

    @Volatile var ipFromPc: String? = null

    private fun localIp(): String? {
        // 1) o jeito oficial do Android: endereços da rede ativa
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
            val lp = cm.getLinkProperties(cm.activeNetwork)
            val ip = lp?.linkAddresses?.map { it.address }?.filterIsInstance<Inet4Address>()?.firstOrNull { !it.isLoopbackAddress }
            if (ip != null) return ip.hostAddress
        } catch (_: Exception) { }
        // 2) o IP que o PC viu (vem no "olá" dele)
        ipFromPc?.let { return it }
        // 3) olhando as interfaces de rede uma por uma
        try {
            val all = NetworkInterface.getNetworkInterfaces()?.toList() ?: return null
            // Prefere cabo/Wi-Fi; ignora VPN e interfaces internas.
            val ips = all.filter { it.isUp && !it.isLoopback && !it.isVirtual }
                .sortedBy { if (it.name.startsWith("eth")) 0 else if (it.name.startsWith("wlan")) 1 else 2 }
                .flatMap { it.inetAddresses.toList() }
                .filterIsInstance<Inet4Address>()
                .filter { it.isSiteLocalAddress }
            return ips.firstOrNull()?.hostAddress
        } catch (e: Exception) {
            return null
        }
    }

    private fun screenSize(): Pair<Int, Int> {
        @Suppress("DEPRECATION")
        val mode = windowManager.defaultDisplay.mode
        return Pair(mode.physicalWidth, mode.physicalHeight)
    }

    fun info(): JSONObject {
        val (w, h) = screenSize()
        return JSONObject()
            .put("sv", 1).put("t", "tv")
            .put("id", installId())
            .put("name", deviceName())
            .put("ip", localIp() ?: "")
            .put("ver", BuildConfig.VERSION_NAME)
            .put("port", PORT_SIG)
            .put("w", w).put("h", h)
            .put("busy", client != null)
    }

    private fun startNetwork() {
        running = true
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            multicastLock = wifi.createMulticastLock("sharevision").apply {
                setReferenceCounted(false)
                acquire()
            }
            // Wi-Fi sem economia de energia: o modo econômico segura pacotes e dá soluço no vídeo.
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            wifiLock = wifi.createWifiLock(mode, "sharevision").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (e: Exception) {
            Log.w(TAG, "sem multicast/wifi lock: ${e.message}")
        }

        // Responde "quem é TV aí?"
        io.execute {
            while (running) {
                try {
                    val ds = DatagramSocket(null)
                    ds.reuseAddress = true
                    ds.broadcast = true
                    ds.bind(InetSocketAddress(PORT_FIND))
                    udp = ds
                    val buf = ByteArray(2048)
                    while (running && !ds.isClosed) {
                        val p = DatagramPacket(buf, buf.size)
                        ds.receive(p)
                        val txt = String(p.data, 0, p.length, Charsets.UTF_8)
                        if (!txt.contains("\"find\"")) continue
                        val reply = info().toString().toByteArray(Charsets.UTF_8)
                        ds.send(DatagramPacket(reply, reply.size, p.address, p.port))
                    }
                } catch (e: Exception) {
                    if (running) {
                        Log.w(TAG, "udp: ${e.message}")
                        Thread.sleep(1500)
                    }
                }
            }
        }

        // Conexão de sinalização com o PC
        io.execute {
            while (running) {
                try {
                    val ss = ServerSocket()
                    ss.reuseAddress = true
                    ss.bind(InetSocketAddress(PORT_SIG))
                    server = ss
                    while (running && !ss.isClosed) {
                        val s = ss.accept()
                        s.tcpNoDelay = true
                        val old = synchronized(clientLock) { val o = client; client = s; o }
                        try { old?.close() } catch (_: Exception) { }
                        io.execute { handleClient(s) }
                    }
                } catch (e: Exception) {
                    if (running) {
                        Log.w(TAG, "tcp: ${e.message}")
                        Thread.sleep(1500)
                    }
                }
            }
        }
    }

    private fun handleClient(s: Socket) {
        try {
            val r = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
            while (true) {
                val line = r.readLine() ?: break
                if (client !== s) break // outro PC assumiu
                if (line.isBlank()) continue
                // Algumas mensagens são resolvidas aqui mesmo, sem passar pela página (mais rápido).
                if (line.startsWith("{\"t\":\"ping\"")) { sendCtl(s, line.replace("\"ping\"", "\"pong\"")); continue }
                if (line.startsWith("{\"t\":\"hello\"")) {
                    try {
                        val hello = JSONObject(line)
                        hello.optString("tvIp").takeIf { it.isNotBlank() }?.let { ipFromPc = it }
                        if (hello.optBoolean("pauseResume")) main.post {
                            if (client === s) {
                                pauseResumeClient = s
                                if (!inForeground) sendCtl(s, "{\"t\":\"pause\"}")
                            }
                        }
                    } catch (_: Exception) { }
                }
                if (line.startsWith("{\"t\":\"rumble\"")) {
                    try {
                        val j = JSONObject(line)
                        main.post {
                            if (client === s) try {
                                vibrate(j.optInt("i"), j.optInt("l"), j.optInt("s"))
                            } catch (e: RuntimeException) {
                                Log.w(TAG, "vibração do controle falhou", e)
                            }
                        }
                    } catch (_: Exception) { }
                    continue
                }
                toJs("SV.fromPc(" + JSONObject.quote(line) + ")")
            }
        } catch (e: Exception) {
            Log.d(TAG, "cliente: ${e.message}")
        } finally {
            try { s.close() } catch (_: Exception) { }
            // Só avisa "o PC saiu" se ninguém tiver conectado no lugar (checar e limpar juntos, sem corrida).
            val gone = synchronized(clientLock) { if (client === s) { client = null; true } else false }
            if (gone) toJs("SV.pcGone()")
        }
    }

    private fun stopNetwork() {
        running = false
        try { video.stop() } catch (_: Exception) { }
        try { audio.stop() } catch (_: Exception) { }
        try { client?.close() } catch (_: Exception) { }
        try { server?.close() } catch (_: Exception) { }
        try { udp?.close() } catch (_: Exception) { }
        client = null
        try { multicastLock?.release() } catch (_: Exception) { }
        try { wifiLock?.release() } catch (_: Exception) { }
    }

    // ---------- controle remoto ----------

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val dev = event.device
        // Controle de videogame: vira controle de Xbox no PC.
        if (streaming && dev != null && isPadKey(event, dev)) {
            contar(dev, true)
            padKey(event, dev)
            return true
        }
        if (streaming && dev != null && !dev.isVirtual && event.action == KeyEvent.ACTION_DOWN) contar(dev, isPadDevice(dev))
        // Controle remoto da TV durante a transmissão: mouse do PC.
        if (streaming) {
            val down = event.action == KeyEvent.ACTION_DOWN
            val name = when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_UP -> "up"
                KeyEvent.KEYCODE_DPAD_DOWN -> "down"
                KeyEvent.KEYCODE_DPAD_LEFT -> "left"
                KeyEvent.KEYCODE_DPAD_RIGHT -> "right"
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "ok"
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE -> "play"
                KeyEvent.KEYCODE_MEDIA_NEXT, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> "next"
                KeyEvent.KEYCODE_MEDIA_PREVIOUS, KeyEvent.KEYCODE_MEDIA_REWIND -> "prev"
                KeyEvent.KEYCODE_CHANNEL_UP, KeyEvent.KEYCODE_PAGE_UP -> "wheelup"
                KeyEvent.KEYCODE_CHANNEL_DOWN, KeyEvent.KEYCODE_PAGE_DOWN -> "wheeldown"
                // Liga/desliga o modo rolagem (setas rolam a página).
                KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS, KeyEvent.KEYCODE_PROG_GREEN,
                KeyEvent.KEYCODE_BOOKMARK -> "scroll"
                KeyEvent.KEYCODE_INFO, KeyEvent.KEYCODE_GUIDE, KeyEvent.KEYCODE_PROG_RED, KeyEvent.KEYCODE_CAPTIONS -> "panel"
                else -> null
            }
            if (name != null) {
                if (event.repeatCount == 0) try { web.evaluateJavascript("SV.rk('$name',$down)", null) } catch (_: Exception) { }
                return true
            }
            // Tecla sem função: conta no Registro do PC (uma vez cada), pra gente saber o que o controle tem.
            if (down && event.keyCode != KeyEvent.KEYCODE_BACK && event.keyCode != KeyEvent.KEYCODE_HOME &&
                teclasContadas.add(Pair(event.deviceId, event.keyCode))) {
                logEntrada("tecla sem mapeamento de ${dev?.name ?: "dispositivo desconhecido"}: " + KeyEvent.keyCodeToString(event.keyCode))
            }
        }
        if (event.keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.action == KeyEvent.ACTION_UP) {
                web.evaluateJavascript("SV.back()") { used ->
                    if (used != "true") finish()
                }
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    // ---------- controles ----------

    private fun watchPads() {
        val im = getSystemService(Context.INPUT_SERVICE) as InputManager
        im.registerInputDeviceListener(object : InputManager.InputDeviceListener {
            override fun onInputDeviceAdded(id: Int) {}
            override fun onInputDeviceChanged(id: Int) {}
            override fun onInputDeviceRemoved(id: Int) {
                contados.remove(id)
                teclasContadas.removeAll { it.first == id }
                val slot = slots.remove(id) ?: return
                sendCtl("{\"t\":\"px\",\"i\":$slot}")
                web.evaluateJavascript("SV.padOff($slot)", null)
            }
        }, main)
    }

    private fun hasJoystick(dev: InputDevice) =
        (dev.sources and InputDevice.SOURCE_JOYSTICK) == InputDevice.SOURCE_JOYSTICK

    private fun controleTouchpad(dev: InputDevice) =
        dev.name.equals("Wireless Controller Touchpad", ignoreCase = true)

    private fun soTouchpadOuSensor(dev: InputDevice): Boolean {
        val name = dev.name.lowercase()
        return !controleTouchpad(dev) && !hasJoystick(dev) &&
            ("touchpad" in name || "motion" in name || "sensor" in name)
    }

    private fun isPadDevice(dev: InputDevice): Boolean {
        if (dev.isVirtual || soTouchpadOuSensor(dev)) return false
        return controleTouchpad(dev) || hasJoystick(dev) ||
            (dev.sources and InputDevice.SOURCE_GAMEPAD) == InputDevice.SOURCE_GAMEPAD
    }

    // Conta no Registro do PC, uma vez por aparelho, como ele foi entendido (ajuda a caçar controle esquisito).
    private val contados = HashSet<Int>()
    private val teclasContadas = HashSet<Pair<Int, Int>>()

    private fun logEntrada(msg: String) {
        sendCtl(JSONObject().put("t", "log").put("m", msg).toString())
    }
    private fun contar(dev: InputDevice, comoPad: Boolean) {
        if (!contados.add(dev.id)) return
        val src = "0x" + Integer.toHexString(dev.sources)
        val msg = "aparelho \"${dev.name}\" (fontes $src) " + if (comoPad) "= controle de jogo" else "= controle remoto (mouse)"
        logEntrada(msg)
    }

    private fun isPadKey(e: KeyEvent, dev: InputDevice): Boolean {
        if (dev.isVirtual || soTouchpadOuSensor(dev)) return false
        if (e.keyCode == KeyEvent.KEYCODE_BUTTON_L2 || e.keyCode == KeyEvent.KEYCODE_BUTTON_R2) return true
        return mask(e.keyCode) != 0 &&
            (KeyEvent.isGamepadButton(e.keyCode) || e.isFromSource(InputDevice.SOURCE_GAMEPAD) ||
                isPadDevice(dev) || slots.containsKey(dev.id))
    }

    private fun slotFor(dev: InputDevice): Int {
        slots[dev.id]?.let { return it }
        val used = slots.values.toSet()
        val free = (0..3).firstOrNull { it !in used } ?: return -1
        slots[dev.id] = free
        pads[free] = Pad()
        vibrando[free] = false
        val name = dev.name ?: "Controle"
        sendCtl(JSONObject().put("t", "padname").put("i", free).put("name", name).toString())
        web.evaluateJavascript("SV.padConnected($free," + JSONObject.quote(name) + ")", null)
        return free
    }

    // Botões no formato do controle de Xbox (XInput).
    private fun mask(code: Int): Int = when (code) {
        KeyEvent.KEYCODE_DPAD_UP -> 0x0001
        KeyEvent.KEYCODE_DPAD_DOWN -> 0x0002
        KeyEvent.KEYCODE_DPAD_LEFT -> 0x0004
        KeyEvent.KEYCODE_DPAD_RIGHT -> 0x0008
        KeyEvent.KEYCODE_BUTTON_START -> 0x0010
        KeyEvent.KEYCODE_BUTTON_SELECT, KeyEvent.KEYCODE_BACK -> 0x0020
        KeyEvent.KEYCODE_BUTTON_THUMBL -> 0x0040
        KeyEvent.KEYCODE_BUTTON_THUMBR -> 0x0080
        KeyEvent.KEYCODE_BUTTON_L1 -> 0x0100
        KeyEvent.KEYCODE_BUTTON_R1 -> 0x0200
        KeyEvent.KEYCODE_BUTTON_MODE -> 0x0400
        KeyEvent.KEYCODE_BUTTON_A, KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
        KeyEvent.KEYCODE_NUMPAD_ENTER -> 0x1000
        KeyEvent.KEYCODE_BUTTON_B -> 0x2000
        KeyEvent.KEYCODE_BUTTON_X -> 0x4000
        KeyEvent.KEYCODE_BUTTON_Y -> 0x8000
        else -> 0
    }

    private fun padKey(e: KeyEvent, dev: InputDevice) {
        if (e.action != KeyEvent.ACTION_DOWN && e.action != KeyEvent.ACTION_UP) return
        if (e.repeatCount != 0) return
        val s = slotFor(dev)
        if (s < 0) return
        val p = pads[s]
        val down = e.action == KeyEvent.ACTION_DOWN
        when (e.keyCode) {
            KeyEvent.KEYCODE_BUTTON_L2 -> p.ltDig = down
            KeyEvent.KEYCODE_BUTTON_R2 -> p.rtDig = down
            else -> {
                val m = mask(e.keyCode)
                p.btn = if (down) p.btn or m else p.btn and m.inv()
            }
        }
        if (down && !p.loggedButton) {
            p.loggedButton = true
            logEntrada("controle ${s + 1}: botão recebido na TV: " + KeyEvent.keyCodeToString(e.keyCode))
        }
        // Botões precisam de um relatório por transição: agrupar down/up pode apagar um toque.
        sendPad(s)
    }

    private fun axis(e: MotionEvent, dev: InputDevice, a: Int): Float? =
        if (dev.getMotionRange(a, e.source) != null) e.getAxisValue(a) else null

    private fun s16(v: Float) = (v.coerceIn(-1f, 1f) * 32767f).toInt()
    private fun u8(v: Float) = (v.coerceIn(0f, 1f) * 255f).toInt()

    override fun dispatchGenericMotionEvent(e: MotionEvent): Boolean {
        val dev = e.device
        if (streaming && dev != null && !dev.isVirtual && !soTouchpadOuSensor(dev) && e.isFromSource(InputDevice.SOURCE_JOYSTICK)
            && e.action == MotionEvent.ACTION_MOVE) {
            val s = slotFor(dev)
            if (s >= 0) {
                val p = pads[s]
                p.lx = s16(axis(e, dev, MotionEvent.AXIS_X) ?: 0f)
                p.ly = s16(-(axis(e, dev, MotionEvent.AXIS_Y) ?: 0f))
                val z = axis(e, dev, MotionEvent.AXIS_Z)
                val rz = axis(e, dev, MotionEvent.AXIS_RZ)
                val rxA = axis(e, dev, MotionEvent.AXIS_RX)
                val ryA = axis(e, dev, MotionEvent.AXIS_RY)
                val rightOnZ = z != null && rz != null
                p.rx = s16(if (rightOnZ) z!! else rxA ?: 0f)
                p.ry = s16(-(if (rightOnZ) rz!! else ryA ?: 0f))
                // Gatilhos: o nome do eixo muda de controle pra controle.
                var lt = axis(e, dev, MotionEvent.AXIS_LTRIGGER) ?: axis(e, dev, MotionEvent.AXIS_BRAKE)
                var rt = axis(e, dev, MotionEvent.AXIS_RTRIGGER) ?: axis(e, dev, MotionEvent.AXIS_GAS)
                if (lt == null && rightOnZ && rxA != null) lt = (rxA + 1f) / 2f
                if (rt == null && rightOnZ && ryA != null) rt = (ryA + 1f) / 2f
                p.lt = u8(lt ?: 0f)
                p.rt = u8(rt ?: 0f)
                val hx = axis(e, dev, MotionEvent.AXIS_HAT_X) ?: 0f
                val hy = axis(e, dev, MotionEvent.AXIS_HAT_Y) ?: 0f
                p.hat = (if (hy < -0.5f) 1 else 0) or (if (hy > 0.5f) 2 else 0) or
                        (if (hx < -0.5f) 4 else 0) or (if (hx > 0.5f) 8 else 0)
                if (!p.loggedAxes && (p.lx != 0 || p.ly != 0 || p.rx != 0 || p.ry != 0 ||
                        p.lt != 0 || p.rt != 0 || p.hat != 0)) {
                    p.loggedAxes = true
                    logEntrada("controle ${s + 1}: movimento recebido na TV (${dev.name})")
                }
                queueFlush(s)
            }
            return true
        }
        return super.dispatchGenericMotionEvent(e)
    }

    private fun sendPad(slot: Int) {
        val p = pads[slot]
        p.dirty = false
        val lt = if (p.ltDig) 255 else p.lt
        val rt = if (p.rtDig) 255 else p.rt
        sendCtl("{\"t\":\"p\",\"v\":[$slot,${p.btn or p.hat},${p.lx},${p.ly},${p.rx},${p.ry},$lt,$rt]}")
    }

    // Agrupa apenas o movimento dos eixos. Botões são enviados em cada transição.
    private fun queueFlush(s: Int) {
        pads[s].dirty = true
        if (flushPosted) return
        flushPosted = true
        main.post {
            flushPosted = false
            for (i in pads.indices) {
                if (pads[i].dirty) sendPad(i)
            }
        }
    }

    // Vibração pedida pelo jogo.
    @Suppress("DEPRECATION")
    private fun vibrate(slot: Int, large: Int, small: Int) {
        val id = slots.entries.firstOrNull { it.value == slot }?.key ?: return
        val dev = InputDevice.getDevice(id) ?: return
        val vib: Vibrator = if (Build.VERSION.SDK_INT >= 31) dev.vibratorManager.defaultVibrator else dev.vibrator
        if (!vib.hasVibrator()) return
        val amp = maxOf(large, small).coerceIn(0, 255)
        // Só manda "parar" se estava vibrando de verdade: o Windows manda "vibração zero" quando o
        // controle virtual aparece, e alguns controles paralelos desligam ao receber esse comando.
        if (amp == 0) { if (vibrando[slot]) { vibrando[slot] = false; vib.cancel() }; return }
        vibrando[slot] = true
        if (Build.VERSION.SDK_INT >= 26) vib.vibrate(VibrationEffect.createOneShot(1500, amp.coerceAtLeast(1)))
        else vib.vibrate(1500)
    }

    override fun onResume() {
        super.onResume()
        Updater.resumed(this)
    }

    override fun onStart() {
        super.onStart()
        inForeground = true
        pauseResumeClient?.takeIf { it === client }?.let { sendCtl(it, "{\"t\":\"resume\"}") }
    }

    override fun onStop() {
        super.onStop()
        inForeground = false
        if (isChangingConfigurations) return
        val s = pauseResumeClient
        if (s != null && s === client) sendCtl(s, "{\"t\":\"pause\"}")
        else web.evaluateJavascript("SV.backgrounded()", null)
    }

    override fun onDestroy() {
        stopNetwork()
        if (current === this) current = null
        try { web.destroy() } catch (_: Exception) { }
        io.shutdownNow()
        writer.shutdown()
        super.onDestroy()
    }
}
