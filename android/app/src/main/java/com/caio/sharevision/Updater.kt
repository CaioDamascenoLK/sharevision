package com.caio.sharevision

import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Procura versão nova nas Releases do GitHub e instala o APK sem precisar de pendrive.
 * A primeira atualização pede pra liberar "instalar apps desconhecidos" pro ShareVision.
 */
object Updater {
    private const val API = "https://api.github.com/repos/CaioDamascenoLK/sharevision/releases/latest"
    private var apkUrl: String? = null
    private var latest: String? = null
    @Volatile private var busy = false

    private fun parts(v: String) = v.trim().removePrefix("v").split(".").map { p -> p.takeWhile { it.isDigit() }.toIntOrNull() ?: 0 }

    fun newer(a: String, b: String): Boolean {
        val x = parts(a); val y = parts(b)
        for (i in 0 until maxOf(x.size, y.size)) {
            val p = x.getOrElse(i) { 0 }; val q = y.getOrElse(i) { 0 }
            if (p != q) return p > q
        }
        return false
    }

    private fun get(url: String): HttpURLConnection {
        val c = URL(url).openConnection() as HttpURLConnection
        c.setRequestProperty("User-Agent", "ShareVision-TV")
        c.setRequestProperty("Accept", "application/vnd.github+json")
        c.connectTimeout = 10000
        c.readTimeout = 20000
        c.instanceFollowRedirects = true
        return c
    }

    fun check(a: MainActivity) {
        Thread {
            try {
                val c = get(API)
                if (c.responseCode != 200) return@Thread
                val j = JSONObject(c.inputStream.bufferedReader().readText())
                val tag = j.optString("tag_name")
                val assets = j.optJSONArray("assets") ?: return@Thread
                var url: String? = null
                for (i in 0 until assets.length()) {
                    val o = assets.getJSONObject(i)
                    if (o.optString("name").endsWith(".apk")) url = o.optString("browser_download_url")
                }
                if (url != null && newer(tag, BuildConfig.VERSION_NAME)) {
                    apkUrl = url
                    latest = tag.removePrefix("v")
                    a.toJs("SV.updateAvailable(" + JSONObject.quote(latest) + ")")
                }
            } catch (e: Exception) {
                Log.d(MainActivity.TAG, "update check: ${e.message}")
            }
        }.start()
    }

    fun install(a: MainActivity) {
        val url = apkUrl ?: return
        if (busy) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !a.packageManager.canRequestPackageInstalls()) {
            try {
                a.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + a.packageName)))
                a.toJs("SV.updateFailed(" + JSONObject.quote("libere \"instalar apps desconhecidos\" pro ShareVision e tente de novo") + ")")
                return
            } catch (e: ActivityNotFoundException) {
                // Algumas TVs não têm essa tela: segue e deixa o instalador do sistema perguntar.
            }
        }
        busy = true
        Thread {
            try {
                val f = File(a.cacheDir, "update.apk")
                val c = get(url)
                val total = c.contentLengthLong
                var done = 0L
                var lastPct = -1
                c.inputStream.use { inp ->
                    f.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = inp.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            done += n
                            if (total > 0) {
                                val pct = (done * 100 / total).toInt()
                                if (pct != lastPct && pct % 5 == 0) { lastPct = pct; a.toJs("SV.updateProgress($pct)") }
                            }
                        }
                    }
                }
                a.toJs("SV.updateProgress(100)")
                val pi = a.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
                val id = pi.createSession(params)
                pi.openSession(id).use { s ->
                    s.openWrite("sharevision.apk", 0, f.length()).use { out ->
                        f.inputStream().use { it.copyTo(out) }
                        s.fsync(out)
                    }
                    var flags = PendingIntent.FLAG_UPDATE_CURRENT
                    if (Build.VERSION.SDK_INT >= 31) flags = flags or PendingIntent.FLAG_MUTABLE
                    val pending = PendingIntent.getBroadcast(a, id, Intent(a, InstallReceiver::class.java), flags)
                    s.commit(pending.intentSender)
                }
            } catch (e: Exception) {
                Log.w(MainActivity.TAG, "update: ${e.message}")
                a.toJs("SV.updateFailed(" + JSONObject.quote(e.message ?: "erro") + ")")
            } finally {
                busy = false
            }
        }.start()
    }
}

class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -999)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                ctx.startActivity(confirm)
            }
            PackageInstaller.STATUS_SUCCESS -> { }
            else -> {
                val m = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "código $status"
                Toast.makeText(ctx, "ShareVision: não deu pra atualizar ($m)", Toast.LENGTH_LONG).show()
                MainActivity.current?.toJs("SV.updateFailed(" + JSONObject.quote(m) + ")")
            }
        }
    }
}
