package fr.maxence.meteo

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Température mesurée en direct par la station Météo-France la plus proche (API « Données d'observation »
 * du portail public-api.meteofrance.fr, clé personnelle et gratuite saisie dans les réglages).
 *
 * La clé reste sur le téléphone : le dépôt et le site sont publics, elle n'y apparaît jamais.
 * La mesure remplace la température « maintenant » et corrige les heures suivantes de l'écart
 * mesuré − prévu, une correction qui s'efface en 6 heures (voir [MeteoData.fresh]).
 */
object Observation {
    private const val PREFS = "meteo"
    private const val API = "https://public-api.meteofrance.fr/public/DPObs/v1/"
    private const val PAQUET = "https://public-api.meteofrance.fr/public/DPPaquetObs/v1/"
    private const val MAX_KM = 20.0
    private const val MAX_STATIONS = 6
    private const val MIN_INTERVAL_MS = 6 * 60_000L
    private const val LIST_TTL_MS = 7 * 24 * 3_600_000L
    /** Une mesure plus vieille ne sert plus (le téléphone hors ligne, l'API muette…). */
    const val MAX_AGE_MS = 90 * 60_000L
    /**
     * Écart maximal (°C) entre la mesure et la prévision du lieu : au-delà, la station ne le représente pas
     * (Bormes, dans un creux, mesurait 2,4° un soir où il faisait 8,4° au bord de l'eau au Lavandou).
     * La station suivante est alors essayée.
     */
    const val MAX_GAP = 3.0

    /**
     * Stations qui ne représentent pas les lieux voisins, gardées seulement s'il n'y a qu'elles : Bormes-les-Mimosas,
     * dans un creux, mesurait 0,6 °C la nuit du 1er au 2 décembre, contre 6,6 à Hyères et 10,4 à l'Île du Levant.
     * La vérification de la prévision ne s'en sert plus non plus (config.json, stations.only).
     */
    private val AVOID = setOf("83019002")

    // À défaut de liste des stations : Bormes-les-Mimosas, à 6,5 km du Lavandou.
    private val FALLBACK = Station("83019002", "Bormes Les Mimosas", 43.1508, 6.3417)

    class Station(val id: String, val name: String, val lat: Double, val lon: Double)

    /** Mesure du lieu du widget (position du téléphone ou lieu principal). */
    private const val MAIN = "obs"
    /** Mesure du lieu affiché dans l'appli quand ce n'est pas celui du widget (ville favorite, autre ville). */
    private const val PLACE = "obsPlace"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun key(context: Context): String = prefs(context).getString("mfKey", "")!!.trim()

    fun setKey(context: Context, key: String) {
        prefs(context).edit().putString("mfKey", key.trim()).remove(MAIN).remove("${MAIN}At").remove(PLACE).remove("${PLACE}At").remove("obsError").apply()
    }

    /** Dernière mesure connue (JSON : t en °C, time en ISO UTC, station, km), ou null. */
    fun cached(context: Context, slot: String = MAIN): JSONObject? =
        prefs(context).getString(slot, null)?.let { runCatching { JSONObject(it) }.getOrNull() }

    /**
     * Mesure gardée la plus utile pour un lieu : celle relevée le plus près de lui (20 km au plus),
     * qu'elle ait été relevée pour le widget ou pour une ville favorite. Null sans clé ou sans station proche.
     */
    fun near(context: Context, lat: Double, lon: Double): JSONObject? {
        if (key(context).isEmpty()) return null
        return listOf(MAIN, PLACE).mapNotNull { cached(context, it) }
            .map { it to LocalForecast.distanceKm(lat, lon, it.optDouble("lat"), it.optDouble("lon")) }
            .filter { it.second <= MAX_KM }
            .minByOrNull { it.second }?.first
    }

    /**
     * Mesure pour un lieu choisi dans l'appli (ville favorite…), gardée à part de celle du widget
     * pour ne pas la remplacer. Réseau : hors du fil principal. Null sans clé ou sans station à 20 km.
     */
    fun measure(context: Context, lat: Double, lon: Double): JSONObject? {
        if (key(context).isEmpty() || lat.isNaN() || lon.isNaN()) return null
        return runCatching { fetch(context, lat, lon, PLACE) }
            .onFailure { Log.i("Meteo", "Mesure Météo-France pour ${"%.3f".format(lat)}, ${"%.3f".format(lon)} impossible : ${it.message}") }
            .getOrNull()
    }

    fun lastError(context: Context): String? = prefs(context).getString("obsError", null)

    /**
     * Ajoute à la prévision la dernière mesure de la station proche de son lieu (champ "obs").
     * Réseau : à appeler hors du fil principal. Sans clé, la prévision est rendue telle quelle.
     */
    fun attach(context: Context, data: JSONObject?): JSONObject? {
        if (data == null || key(context).isEmpty()) return data
        val lat = data.optDouble("lat", Double.NaN)
        val lon = data.optDouble("lon", Double.NaN)
        if (lat.isNaN() || lon.isNaN()) return data
        // Une mesure n'est gardée que si elle est plausible pour ce lieu (proche de sa prévision).
        val check = { t: Double, time: String -> rejection(data, t, time) }
        val obs = runCatching { fetch(context, lat, lon, MAIN, check) }
            .onFailure {
                Log.w("Meteo", "Mesure Météo-France impossible : $it")
                prefs(context).edit().putString("obsError", it.message ?: it.javaClass.simpleName).apply()
            }
            .getOrNull() ?: cached(context)?.takeIf { check(it.optDouble("t"), it.optString("time")) == null }
        if (obs != null && LocalForecast.distanceKm(lat, lon, obs.optDouble("lat"), obs.optDouble("lon")) <= MAX_KM) data.put("obs", obs)
        return data
    }

    /** Null si la mesure convient au lieu de [data], sinon la raison (affichée dans les réglages). */
    private fun rejection(data: JSONObject, t: Double, time: String): String? {
        val ms = runCatching { java.time.Instant.parse(time).toEpochMilli() }.getOrNull() ?: return null
        val forecast = MeteoData.forecastAt(data, ms) ?: return null
        if (t.isNaN() || Math.abs(t - forecast) <= MAX_GAP) return null
        return "${MeteoData.tenth(t)}° mesurés pour ${MeteoData.tenth(forecast)}° prévus"
    }

    private fun fetch(context: Context, lat: Double, lon: Double, slot: String, check: (Double, String) -> String? = { _, _ -> null }): JSONObject? {
        val p = prefs(context)
        // Pas plus d'une mesure toutes les 6 minutes (rythme des mesures) pour le même endroit,
        // y compris si elle vient d'être relevée pour l'autre usage (widget ou appli au même endroit).
        for (s in listOf(slot, if (slot == MAIN) PLACE else MAIN)) {
            val last = cached(context, s) ?: continue
            if (System.currentTimeMillis() - p.getLong("${s}At", 0) < MIN_INTERVAL_MS &&
                LocalForecast.distanceKm(lat, lon, last.optDouble("forLat"), last.optDouble("forLon")) < 1.0 &&
                check(last.optDouble("t"), last.optString("time")) == null) return last
        }
        val list = stations(context)
        val candidates = list
            .map { it to LocalForecast.distanceKm(lat, lon, it.lat, it.lon) }
            .filter { it.second <= MAX_KM }
            .sortedBy { it.second }
            .take(MAX_STATIONS)
        val celsius = { m: JSONObject -> Math.round((m.getDouble("t") - 273.15) * 10) / 10.0 }
        val fresh = { m: JSONObject ->
            runCatching { System.currentTimeMillis() - java.time.Instant.parse(m.getString("validity_time")).toEpochMilli() < MAX_AGE_MS }.getOrDefault(false)
        }
        // 1. API ciblée « Données d'observation » (DPObs) : station par station.
        var error: Throwable? = null
        val found = mutableListOf<Triple<JSONObject, Station, Double>>()
        for ((s, km) in candidates) {
            val m = try {
                latest(context, s.id, "infrahoraire-6m") ?: latest(context, s.id, "horaire")
            } catch (e: Exception) { error = e; break } ?: continue
            if (fresh(m)) found += Triple(m, s, km)
        }
        // 2. API « Paquet observations » (DPPaquetObs) : toutes les stations d'un département d'un coup.
        //    Une clé peut n'être abonnée qu'à l'une des deux API.
        var records = emptyList<JSONObject>()
        if (found.isEmpty()) {
            val depts = candidates.map { it.first.id.take(2) }.distinct().ifEmpty { listOf("83").takeIf { LocalForecast.distanceKm(lat, lon, FALLBACK.lat, FALLBACK.lon) < 60 } ?: emptyList() }
            records = try { paquet(context, depts) } catch (e: Exception) { error = error ?: e; emptyList() }
            found += records
                .groupBy { it.optString("geo_id_insee").padStart(8, '0') }
                .mapNotNull { (id, rs) ->
                    val m = rs.maxByOrNull { it.getString("validity_time") }?.takeIf(fresh) ?: return@mapNotNull null
                    val known = list.firstOrNull { it.id == id } ?: FALLBACK.takeIf { it.id == id }
                    val sLat = m.optDouble("lat").takeIf { !it.isNaN() } ?: known?.lat ?: return@mapNotNull null
                    val sLon = m.optDouble("lon").takeIf { !it.isNaN() } ?: known?.lon ?: return@mapNotNull null
                    val st = Station(id, known?.name ?: "station $id", sLat, sLon)
                    Triple(m, st, LocalForecast.distanceKm(lat, lon, sLat, sLon))
                }
                .filter { it.third <= MAX_KM }
                .sortedBy { it.third }
                .take(MAX_STATIONS)
        }
        // Stations plausibles pour le lieu (proches de sa prévision) ; Bormes seulement s'il n'y a qu'elle.
        val rejected = mutableListOf<String>()
        val ok = found.filter { (m, st) ->
            val why = check(celsius(m), m.getString("validity_time"))
            if (why != null) { rejected += "${st.name} : $why"; Log.i("Meteo", "Station écartée : ${st.name}, $why") }
            why == null
        }
        val used = ok.filter { it.second.id !in AVOID }.ifEmpty { ok }
        if (used.isNotEmpty()) return save(context, used, celsius, lat, lon, slot)
        if (rejected.isNotEmpty()) throw IllegalStateException("stations trop différentes du lieu, mesure ignorée (${rejected.distinct().joinToString(" ; ")})")
        error?.let { throw it }
        if (candidates.isEmpty() && records.isEmpty()) throw IllegalStateException("aucune station Météo-France à moins de ${MAX_KM.toInt()} km")
        throw IllegalStateException("aucune mesure récente des stations proches")
    }

    /**
     * Mesure retenue : moyenne des stations gardées, pondérée par l'inverse de la distance
     * (au Lavandou, Hyères au bord de l'eau et l'Île du Levant en mer encadrent le front de mer).
     */
    private fun save(context: Context, used: List<Triple<JSONObject, Station, Double>>, celsius: (JSONObject) -> Double, lat: Double, lon: Double, slot: String): JSONObject {
        val w = used.map { 1 / Math.max(1.0, it.third) }
        val t = used.indices.sumOf { celsius(used[it].first) * w[it] } / w.sum()
        val nearest = used.minByOrNull { it.third }!!
        val out = JSONObject()
            .put("t", Math.round(t * 10) / 10.0)
            .put("time", used.minOf { it.first.getString("validity_time") })
            .put("station", used.sortedBy { it.third }.joinToString(", ") { it.second.name })
            .put("id", nearest.second.id)
            .put("km", Math.round(nearest.third * 10) / 10.0)
            .put("lat", nearest.second.lat).put("lon", nearest.second.lon)
            .put("forLat", lat).put("forLon", lon)
            .put("detail", JSONArray(used.map { JSONObject().put("station", it.second.name).put("t", celsius(it.first)).put("km", Math.round(it.third * 10) / 10.0) }))
        Log.i("Meteo", "Mesure Météo-France : ${out.optString("station")} ${out.optDouble("t")}° à ${out.optString("time")}")
        val e = prefs(context).edit().putString(slot, out.toString()).putLong("${slot}At", System.currentTimeMillis())
        // L'erreur affichée dans les réglages est celle du widget.
        if (slot == MAIN) e.remove("obsError")
        e.apply()
        return out
    }

    /** Mesures 6 min (à défaut horaires) des stations des départements donnés, avec une température. */
    private fun paquet(context: Context, depts: List<String>): List<JSONObject> {
        val out = mutableListOf<JSONObject>()
        for (d in depts) for (kind in listOf("infrahoraire-6m", "horaire")) {
            // Nom du paramètre selon les versions de la documentation : on essaie les deux graphies.
            val body = get(context, "${PAQUET}paquet/$kind?id-departement=$d&format=json")
                ?: get(context, "${PAQUET}paquet/$kind?id_departement=$d&format=json") ?: continue
            val arr = runCatching { JSONArray(body) }.getOrNull() ?: continue
            val rs = (0 until arr.length()).map { arr.getJSONObject(it) }
                .filter { it.has("t") && !it.isNull("t") && it.has("validity_time") && it.has("geo_id_insee") }
            if (rs.isNotEmpty()) { out += rs; break }
        }
        return out
    }

    /** Dernière mesure de température d'une station, ou null si elle n'en publie pas. */
    private fun latest(context: Context, id: String, kind: String): JSONObject? {
        val body = get(context, "${API}station/$kind?id_station=$id&format=json") ?: return null
        val arr = runCatching { JSONArray(body) }.getOrNull() ?: return null
        return (0 until arr.length()).map { arr.getJSONObject(it) }
            .filter { it.has("t") && !it.isNull("t") && it.has("validity_time") }
            .maxByOrNull { it.getString("validity_time") }
    }

    /** Stations Météo-France (liste gardée une semaine) ; à défaut, Bormes-les-Mimosas. */
    private fun stations(context: Context): List<Station> {
        val p = prefs(context)
        val fresh = System.currentTimeMillis() - p.getLong("mfStationsAt", 0) < LIST_TTL_MS
        var csv = if (fresh) p.getString("mfStations", null) else null
        if (csv == null) {
            csv = runCatching { get(context, "${API}liste-stations") }.onFailure { Log.w("Meteo", "Liste des stations : $it") }.getOrNull()
            if (csv != null && parseStations(csv).isNotEmpty()) p.edit().putString("mfStations", csv).putLong("mfStationsAt", System.currentTimeMillis()).apply()
            else csv = p.getString("mfStations", null)
        }
        return csv?.let { parseStations(it) }?.takeIf { it.isNotEmpty() } ?: listOf(FALLBACK)
    }

    /** Liste CSV (séparateur ;) : on repère les colonnes par leur nom, sans dépendre de leur ordre. */
    fun parseStations(csv: String): List<Station> {
        val lines = csv.lineSequence().filter { it.isNotBlank() }.toList()
        if (lines.size < 2) return emptyList()
        val head = lines[0].split(';').map { it.trim().trim('"').lowercase() }
        fun col(vararg names: String) = head.indexOfFirst { h -> names.any { h == it } }.takeIf { it >= 0 }
            ?: head.indexOfFirst { h -> names.any { h.contains(it) } }
        val iId = col("id_station", "id"); val iName = col("nom_usuel", "nom")
        val iLat = col("latitude", "lat"); val iLon = col("longitude", "lon")
        if (iId < 0 || iLat < 0 || iLon < 0) return emptyList()
        return lines.drop(1).mapNotNull { line ->
            val c = line.split(';').map { it.trim().trim('"') }
            val lat = c.getOrNull(iLat)?.replace(',', '.')?.toDoubleOrNull() ?: return@mapNotNull null
            val lon = c.getOrNull(iLon)?.replace(',', '.')?.toDoubleOrNull() ?: return@mapNotNull null
            val id = c.getOrNull(iId)?.padStart(8, '0') ?: return@mapNotNull null
            Station(id, c.getOrNull(iName)?.let(::prettyName) ?: id, lat, lon)
        }
    }

    /** « BORMES LES MIMOSAS » → « Bormes Les Mimosas ». */
    private fun prettyName(raw: String) = raw.lowercase().split(' ', '-').filter { it.isNotEmpty() }
        .joinToString(" ") { it.replaceFirstChar(Char::titlecase) }

    /**
     * GET avec la clé : « clé d'API » du portail (en-tête apikey) ; si refusée, essai comme jeton OAuth.
     * Renvoie null si la station n'a pas ces données (404, liste vide), lève une erreur si la clé est refusée.
     */
    private fun get(context: Context, url: String): String? {
        val key = key(context)
        var code = 0
        for (bearer in listOf(false, true)) {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10000; readTimeout = 10000
                if (bearer) setRequestProperty("Authorization", "Bearer $key") else setRequestProperty("apikey", key)
                setRequestProperty("Accept", "*/*")
            }
            try {
                code = conn.responseCode
                if (code in 200..299) return conn.inputStream.bufferedReader().use { it.readText() }
                if (code == 404 || code == 204 || code == 400) return null
                if (code != 401 && code != 403) throw java.io.IOException("Météo-France : HTTP $code")
            } finally {
                conn.disconnect()
            }
        }
        throw IllegalStateException(if (code == 401 || code == 403) "clé Météo-France refusée (HTTP $code)" else "Météo-France : HTTP $code")
    }
}
