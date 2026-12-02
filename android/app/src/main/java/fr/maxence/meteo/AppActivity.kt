package fr.maxence.meteo

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * L'appli complète, dans l'APK : l'interface (prévision 48 h, vent, 10 jours détaillés, sorties, mer, radars,
 * prévu vs réel, sources) est embarquée dans l'APK ; seules les données de prévision viennent d'Internet,
 * et le téléphone garde la dernière copie pour fonctionner hors ligne.
 */
class AppActivity : Activity() {

    private lateinit var web: WebView
    private val geoCallbacks = mutableListOf<Pair<String, GeolocationPermissions.Callback>>()
    private var asking = false
    private var lastRefresh = 0L

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AlertJob.schedule(this)
        askStartupPermissions()
        refreshWidget()
        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            setGeolocationEnabled(true)
            mediaPlaybackRequiresUserGesture = true
        }
        web.addJavascriptInterface(Bridge(), "MeteoApp")
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.url.host == HOST) serve(request.url) else null

            // Liens vers d'autres sites (bulletins, radars) : dans le navigateur du téléphone.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == HOST || !request.isForMainFrame) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                if (Position.granted(this@AppActivity)) callback.invoke(origin, true, false)
                else {
                    // Une seule demande à la fois : les suivantes attendent la réponse de la première.
                    geoCallbacks.add(origin to callback)
                    if (!asking) ask(Position.PERMISSIONS)
                }
            }

            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.w(TAG, "Page : ${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }
        }
        setContentView(web)
        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl("https://$HOST/index.html")
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    // Comme les réglages : notifications (Android 13+) et position pour le widget, demandées au premier lancement.
    private fun askStartupPermissions() {
        val prefs = getSharedPreferences("meteo", MODE_PRIVATE)
        val perms = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean("notif_asked", false) &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            prefs.edit().putBoolean("notif_asked", true).apply()
            perms.add(android.Manifest.permission.POST_NOTIFICATIONS)
        }
        // Position exacte demandée une fois de plus à ceux qui n'avaient donné que l'approximative (anciennes versions) :
        // à ~2 km près, la commune affichée et la prévision pouvaient être celles d'à côté.
        if (Position.follow(this) && !Position.precise(this) && (!Position.granted(this) || !prefs.getBoolean("fine_asked", false))) {
            prefs.edit().putBoolean("fine_asked", true).apply()
            perms.addAll(Position.PERMISSIONS)
        }
        if (perms.isNotEmpty()) ask(perms.toTypedArray()) else askBackground()
    }

    /**
     * Sans « Toujours autoriser », Android ne donne aucune position au widget appli fermée :
     * il restait sur le lieu de la dernière ouverture de l'appli. On l'explique et on le propose une fois.
     */
    private fun askBackground() {
        val prefs = getSharedPreferences("meteo", MODE_PRIVATE)
        if (!Position.follow(this) || !Position.granted(this) || Position.backgroundGranted(this) || prefs.getBoolean("bg_asked", false)) return
        prefs.edit().putBoolean("bg_asked", true).apply()
        android.app.AlertDialog.Builder(this)
            .setTitle("Widget à votre position")
            .setMessage(
                "Pour que le widget affiche la météo de l'endroit où vous êtes, même quand l'appli est fermée, " +
                    "Android demande l'autorisation « Toujours autoriser » pour la position" +
                    (if (Build.VERSION.SDK_INT >= 30) " (choisissez-la sur l'écran suivant)." else "."),
            )
            .setPositiveButton("Autoriser") { _, _ -> ask(arrayOf(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION)) }
            .setNegativeButton("Plus tard", null)
            .show()
    }

    private fun ask(perms: Array<String>) {
        asking = true
        requestPermissions(perms, PERMS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != PERMS) return
        asking = false
        val ok = Position.granted(this)
        geoCallbacks.forEach { (origin, cb) -> cb.invoke(origin, ok, false) }
        geoCallbacks.clear()
        if (permissions.any { it in Position.PERMISSIONS || it == android.Manifest.permission.ACCESS_BACKGROUND_LOCATION }) refreshWidget()
        askBackground()
    }

    // Retour dans l'appli (elle restait souvent ouverte en arrière-plan) : le widget reprend la position actuelle.
    override fun onResume() {
        super.onResume()
        if (System.currentTimeMillis() - lastRefresh > 2 * 60_000) refreshWidget()
    }

    /** Met à jour le widget et les alertes en arrière-plan, comme à l'ouverture des réglages. */
    private fun refreshWidget() {
        lastRefresh = System.currentTimeMillis()
        val ctx = applicationContext
        thread {
            val data = MeteoData.refresh(ctx)
            runCatching { MeteoWidget.render(ctx, data) }.onFailure { Log.e(TAG, "Widget", it) }
            if (MeteoData.lastError(ctx) == null) runCatching { Notifier.notifyNew(ctx, data) }.onFailure { Log.e(TAG, "Alertes", it) }
            // Nouvelle mesure de la station : la page recale sa température.
            if (data?.has("obs") == true) runOnUiThread { runCatching { web.evaluateJavascript("window.onObservation && window.onObservation()", null) } }
        }
    }

    @Deprecated("Bouton retour : ferme d'abord une page ouverte dans l'appli")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else @Suppress("DEPRECATION") super.onBackPressed()
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    /** Fichiers de l'interface depuis l'APK ; données de prévision depuis le site, avec copie hors ligne. */
    private fun serve(url: Uri): WebResourceResponse {
        val path = url.path.orEmpty().trimStart('/').ifEmpty { "index.html" }
        if (path.startsWith("data/") || path == "config.json") return remote(path)
        return try {
            WebResourceResponse(mime(path), "utf-8", assets.open("web/$path"))
        } catch (e: Exception) {
            notFound()
        }
    }

    private fun remote(path: String): WebResourceResponse {
        val copy = File(cacheDir, "web/" + path.replace('/', '_'))
        try {
            val conn = URL(MeteoData.siteUrl(this) + path + "?t=" + System.currentTimeMillis()).openConnection() as HttpURLConnection
            conn.connectTimeout = 10_000
            conn.readTimeout = 20_000
            conn.setRequestProperty("Cache-Control", "no-cache")
            try {
                if (conn.responseCode == 200) {
                    val body = conn.inputStream.use { it.readBytes() }
                    copy.parentFile?.mkdirs()
                    runCatching { copy.writeBytes(body) }
                    return WebResourceResponse(mime(path), "utf-8", ByteArrayInputStream(body))
                }
                if (conn.responseCode == 404) return notFound()
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Hors ligne pour $path : ${e.message}")
        }
        // Pas de réseau : dernière prévision reçue.
        return if (copy.exists()) WebResourceResponse(mime(path), "utf-8", copy.inputStream()) else notFound()
    }

    private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun mime(path: String) = when (path.substringAfterLast('.')) {
        "html" -> "text/html"
        "js", "mjs" -> "text/javascript"
        "css" -> "text/css"
        "json", "webmanifest" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "woff2" -> "font/woff2"
        else -> "application/octet-stream"
    }

    inner class Bridge {
        private var measuring = false
        private var nextMeasure: DoubleArray? = null

        @JavascriptInterface
        fun openSettings() {
            runOnUiThread { startActivity(Intent(this@AppActivity, MainActivity::class.java)) }
        }

        /** Barres du téléphone (heure, batterie, navigation) aux couleurs du ciel affiché par la page. */
        @JavascriptInterface
        fun setBars(top: String?, bottom: String?) {
            val t = runCatching { android.graphics.Color.parseColor(top) }.getOrNull() ?: return
            val b = runCatching { android.graphics.Color.parseColor(bottom) }.getOrNull() ?: t
            runOnUiThread {
                window.statusBarColor = t
                window.navigationBarColor = b
                // Ciel toujours assez sombre : icônes claires.
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = window.decorView.systemUiVisibility and
                    (android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR).inv()
                web.setBackgroundColor(b)
            }
        }

        /** Dernière mesure de la station Météo-France proche (JSON), si une clé est saisie dans les réglages. */
        @JavascriptInterface
        fun observation(): String? =
            if (Observation.key(applicationContext).isEmpty()) null else Observation.cached(applicationContext)?.toString()

        /** Mesure gardée de la station la plus proche d'un lieu (widget ou ville favorite), JSON ou null. */
        @JavascriptInterface
        fun observationNear(lat: Double, lon: Double): String? = Observation.near(applicationContext, lat, lon)?.toString()

        /**
         * Demande la mesure de la station proche du lieu affiché (ville favorite…), en arrière-plan ;
         * la page est prévenue à l'arrivée et la lit avec [observationNear].
         */
        @JavascriptInterface
        fun measure(lat: Double, lon: Double) {
            val ctx = applicationContext
            if (Observation.key(ctx).isEmpty()) return
            // Une seule demande à la fois ; si l'on change encore de ville entre-temps, seule la dernière compte.
            synchronized(this) {
                nextMeasure = doubleArrayOf(lat, lon)
                if (measuring) return
                measuring = true
            }
            thread {
                while (true) {
                    val p = synchronized(this) { nextMeasure.also { nextMeasure = null } ?: run { measuring = false; null } } ?: break
                    if (Observation.measure(ctx, p[0], p[1]) != null) runOnUiThread { runCatching { web.evaluateJavascript("window.onObservation && window.onObservation()", null) } }
                }
            }
        }

        /** Appelé par la page une fois la prévision affichée (sert aussi à l'essai sur émulateur). */
        @JavascriptInterface
        fun ready(place: String?, days: Int) {
            Log.i(TAG, "Appli affichée : $place, $days jours")
        }
    }

    companion object {
        private const val HOST = "appassets.androidplatform.net"
        private const val TAG = "Meteo"
        private const val PERMS = 7
    }
}
