package com.caio.sharevision

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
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
        web = WebView(this)
        web.setBackgroundColor(0xFF000000.toInt())
        web.isFocusable = true
        web.isFocusableInTouchMode = true
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
        }
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                pageReady = true
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                // A WebView travou (falta de memória, por exemplo): recomeça a tela do zero.
                Log.w(TAG, "WebView caiu, recriando")
                main.post { recreate() }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                Log.d(TAG, "js: ${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }

            // Sem isso a WebView mostra um ícone cinza de "play" antes do vídeo começar.
            override fun getDefaultVideoPoster(): Bitmap =
                Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
        }
        web.addJavascriptInterface(Bridge(), "Android")
        setContentView(web)
        hideSystemUi()
        web.loadUrl("file:///android_asset/receiver.html")
        web.requestFocus()

        startNetwork()
        main.postDelayed({ Updater.check(this) }, 4000)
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
        main.post { if (!isDestroyed) web.evaluateJavascript(code, null) }
    }

    inner class Bridge {
        @JavascriptInterface
        fun send(msg: String) {
            val s = client ?: return
            writer.execute {
                try {
                    val out = s.getOutputStream()
                    out.write((msg + "\n").toByteArray(Charsets.UTF_8))
                    out.flush()
                } catch (e: Exception) {
                    Log.w(TAG, "envio falhou: ${e.message}")
                }
            }
        }

        @JavascriptInterface
        fun info(): String = info().toString()

        @JavascriptInterface
        fun log(m: String) {
            Log.d(TAG, "js: $m")
        }

        @JavascriptInterface
        fun installUpdate() {
            Updater.install(this@MainActivity)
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

    private fun localIp(): String? {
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
        try { client?.close() } catch (_: Exception) { }
        try { server?.close() } catch (_: Exception) { }
        try { udp?.close() } catch (_: Exception) { }
        client = null
        try { multicastLock?.release() } catch (_: Exception) { }
        try { wifiLock?.release() } catch (_: Exception) { }
    }

    // ---------- controle remoto ----------

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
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

    override fun onStop() {
        super.onStop()
        // Saiu do app (botão home): avisa o PC e fecha, pra não ficar som tocando escondido.
        if (!isChangingConfigurations) {
            Bridge().send("{\"t\":\"stop\"}")
            main.postDelayed({ if (!isDestroyed) finish() }, 200)
        }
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
