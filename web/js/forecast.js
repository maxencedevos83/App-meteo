// Assemble la prévision finale (appli) et le résumé compact (widgets).
import { combine, daily, codeLabel, codeEmoji, dirLabel, localKey, kmh, hoursBetween } from './ensemble.js';
import { buildActivities, hasSeaData } from './activities.js';
import { skyDay } from './astro.js';
import { mountainSources, applyRainSnow, mountainDays, mountainActivityOptions } from './mountain.js';

const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const r0 = (v) => (v == null ? null : Math.round(v));

export function isDayAt(time, sun) {
  const day = sun?.find((s) => s.date === time.slice(0, 10));
  if (!day) { const h = +time.slice(11, 13); return h >= 7 && h < 20; }
  return time >= day.sunrise && time < day.sunset;
}

export function rainNextHour(minutely, nowKey) {
  if (!minutely?.length) return { text: null, slots: [] };
  // Garde le créneau de 15 min en cours et les suivants.
  const nowMs = Date.parse(nowKey + ':00Z');
  const slots = minutely.filter((m) => Date.parse(m.time + ':00Z') + 15 * 60000 > nowMs).slice(0, 5);
  if (!slots.length) return { text: null, slots: [] };
  const wet = (m) => (m.precip ?? 0) >= 0.1;
  const hhmm = (t) => t.slice(11, 16).replace(':', 'h');
  let text;
  if (wet(slots[0])) {
    const end = slots.find((m) => !wet(m));
    text = end ? `Pluie en cours, fin vers ${hhmm(end.time)}` : 'Pluie en cours sur l\'heure';
  } else {
    const start = slots.find(wet);
    text = start ? `Pluie vers ${hhmm(start.time)}` : 'Pas de pluie dans l\'heure';
  }
  return { text, slots: slots.map((m) => ({ time: m.time, precip: r1(m.precip) })) };
}

// sources : modèles Open-Meteo + Windguru, déjà normalisés.
// mountain : lieu montagneux (mountain.js, buildMountain), sinon null.
// Correction jour/nuit (voir diurnalBias dans scripts/verify.mjs) : celle du ciel prévu si on la connaît.
export function diurnalFix(diurnal, time, cloud) {
  if (!diurnal) return 0;
  const h = +time.slice(11, 13);
  const regime = cloud == null ? null : diurnal[cloud < 40 ? 'clear' : 'cloudy']?.[h];
  return regime ?? diurnal.all?.[h] ?? 0;
}

export function buildForecast({ config, sources, ensemblePop = {}, nowcast = null, marine = null, mountain = null, skill = {}, scores = null, errors = [], now = new Date(), diurnal = null }) {
  const nowKey = localKey(now, config.timezone);
  // En montagne, les modèles à maille fine (AROME) pèsent davantage, puis la limite pluie-neige décide pluie ou neige.
  const { hours, weights } = combine(mountain ? mountainSources(sources) : sources, { now: nowKey, skill, ensemblePop });
  // Écart jour/nuit mesuré au lieu : les températures sont recalées avant de calculer mini et maxi du jour.
  for (const h of hours) {
    const fix = diurnalFix(diurnal, h.time, h.cloud);
    h.tempFix = fix;
    if (fix && h.temp != null) h.temp -= fix;
    if (fix && h.feels != null) h.feels -= fix;
  }
  if (mountain) applyRainSnow(hours, mountain);
  const days = daily(hours);
  // Soleil et lune calculés pour le lieu (sans dépendre d'un service).
  const sky = new Map(days.map((d) => [d.date, skyDay(d.date, config.latitude, config.longitude, config.timezone)]));
  const sun = nowcast?.sun?.length ? nowcast.sun : [...sky.values()].map((x) => ({ date: x.date, sunrise: `${x.date}T${x.sunrise}`, sunset: `${x.date}T${x.sunset}` }));
  for (const h of hours) h.isDay = isDayAt(h.time, sun);
  for (const d of days) {
    const { date, ...k } = sky.get(d.date);
    Object.assign(d, k);
    const s = nowcast?.sun?.find((x) => x.date === d.date);
    if (s) d.uv = s.uv;
  }

  // Détail par modèle sur 48 h, pour comparer les sources.
  const models = sources.map((s) => {
    const idx = s.times.findIndex((t) => t >= nowKey.slice(0, 13) + ':00');
    const sl = (arr) => (idx < 0 ? [] : arr.slice(idx, idx + 48).map(r1));
    return {
      id: s.id, label: s.label, provider: s.provider, weight: r1((weights[s.id] || 0) * 100),
      times: idx < 0 ? [] : s.times.slice(idx, idx + 48),
      temp: sl(s.data.temp || []), wind: sl(s.data.wind || []), gust: sl(s.data.gust || []), precip: sl(s.data.precip || []),
    };
  }).sort((a, b) => b.weight - a.weight);

  const seaHours = marine ? marine.filter((m) => m.time >= nowKey.slice(0, 13) + ':00').slice(0, 120) : null;
  // Lieu au bord de la mer : déclaré dans la config (orientation de plage) ou vagues connues à cet endroit.
  const coastal = config.shoreFacing != null || hasSeaData(seaHours);

  return {
    generatedAt: now.toISOString(),
    place: config.place,
    latitude: config.latitude,
    longitude: config.longitude,
    timezone: config.timezone,
    shoreFacing: config.shoreFacing ?? 180,
    coastal,
    now: nowKey,
    rain: rainNextHour(nowcast?.minutely, nowKey),
    hours: hours.map((h) => ({
      time: h.time, temp: r1(h.temp), feels: r1(h.feels), tempSpread: r1(h.tempSpread), tempFix: h.tempFix || 0,
      precip: r1(h.precip), pop: h.pop == null ? null : r0(h.pop * 100), wind: r0(h.wind), gust: r0(h.gust),
      windSpread: r1(h.windSpread), dir: r0(h.dir), cloud: r0(h.cloud), rh: r0(h.rh), pressure: r0(h.pressure),
      code: h.code, isDay: h.isDay, confidence: h.confidence, n: h.n,
      ...(mountain ? { freezing: h.freezing ?? null, rainSnow: h.rainSnow ?? null } : {}),
    })),
    days: days.map((d) => ({ ...d, min: r1(d.min), max: r1(d.max), precip: r1(d.precip), pop: r0(d.pop * 100), wind: r0(d.wind), gust: r0(d.gust), dir: r0(d.dir) })),
    marine: seaHours,
    activities: buildActivities(hours, seaHours, config.shoreFacing ?? 180, coastal, mountainActivityOptions(mountain)),
    // Bulletin de montagne résumé (sans le détail horaire, déjà repris dans les heures).
    mountain: mountain ? {
      altitude: mountain.altitude, summit: mountain.summit, relief: mountain.relief, massif: mountain.massif, bulletin: mountain.bulletin,
      days: mountainDays(mountain, days.map((d) => d.date)),
    } : null,
    models,
    scores,
    errors,
  };
}

// Recale une prévision déjà calculée sur l'heure actuelle : GitHub ne lance pas toujours la mise à jour
// toutes les 30 min, et une prévision vieille de quelques heures afficherait encore la nuit au matin.
export function freshen(fc, now = new Date()) {
  const nowKey = localKey(now, fc.timezone);
  const hourKey = nowKey.slice(0, 13) + ':00';
  const skip = fc.hours.findIndex((h) => h.time >= hourKey);
  if (skip <= 0) return { ...fc, now: nowKey > fc.now ? nowKey : fc.now };
  const today = nowKey.slice(0, 10);
  return {
    ...fc,
    now: nowKey,
    hours: fc.hours.slice(skip),
    days: fc.days.filter((d) => d.date >= today),
    marine: fc.marine?.filter((m) => m.time >= hourKey) ?? fc.marine,
    // La pluie dans l'heure n'a plus de sens après une heure.
    rain: now - Date.parse(fc.generatedAt) < 3600000 ? fc.rain : { text: null, slots: [] },
    activities: (fc.activities || []).map((a) => ({ ...a, scores: a.scores.slice(skip), windows: a.windows.filter((w) => w.end >= hourKey) })),
  };
}

// Mesure d'une station proche (API Météo-France d'observations, lue par l'appli Android) :
// la courbe est recalée sur la température mesurée, écart complet jusqu'à l'heure de la mesure,
// puis effacé linéairement en 6 h. Même règle que MeteoData.correct côté widget.
export const OBS_MAX_AGE_MIN = 90;
const OBS_MAX_KM = 20;
const OBS_FADE_H = 6;
export const OBS_MAX_GAP = 3; // °C, comme Observation.MAX_GAP côté Android
const km = (a, b) => {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

export function applyObservation(fc, obs, now = new Date()) {
  if (!obs || obs.t == null || !obs.time || !fc?.hours?.length) return fc;
  const at = Date.parse(obs.time);
  if (!Number.isFinite(at) || now - at > OBS_MAX_AGE_MIN * 60000 || at - now > 15 * 60000) return fc;
  if (km({ lat: fc.latitude, lon: fc.longitude }, obs) > OBS_MAX_KM) return fc;
  const key = localKey(new Date(at), fc.timezone);
  const i = fc.hours.findIndex((h) => h.time >= key);
  if (i < 0) return fc;
  let forecast = fc.hours[i].temp;
  if (i > 0 && fc.hours[i].time > key) {
    const a = fc.hours[i - 1], b = fc.hours[i];
    if (a.temp == null || b.temp == null) return fc;
    forecast = a.temp + (b.temp - a.temp) * (hoursBetween(a.time, key) / hoursBetween(a.time, b.time));
  }
  if (forecast == null) return fc;
  // Station trop différente de la prévision du lieu (creux froid, autre exposition…) : elle ne le représente pas.
  if (Math.abs(obs.t - forecast) > OBS_MAX_GAP) return fc;
  const delta = obs.t - forecast;
  const hours = fc.hours.map((h) => {
    const lead = hoursBetween(key, h.time);
    const w = lead <= 0 ? 1 : Math.max(0, 1 - lead / OBS_FADE_H);
    if (!w) return h;
    return { ...h, temp: h.temp == null ? h.temp : r1(h.temp + delta * w), feels: h.feels == null ? h.feels : r1(h.feels + delta * w) };
  });
  return { ...fc, hours, obs: { ...obs, delta: r1(delta), localTime: key } };
}

// Température « maintenant » au dixième : les valeurs horaires sont celles de l'heure pile,
// on interpole donc entre l'heure en cours et la suivante selon les minutes écoulées.
export function nowValue(fc, key = 'temp') {
  const [a, b] = fc.hours || [];
  if (a?.[key] == null) return null;
  const sameHour = fc.now && a.time.slice(0, 13) === fc.now.slice(0, 13);
  const f = sameHour ? (+fc.now.slice(14, 16) || 0) / 60 : 0;
  return r1(b?.[key] == null ? a[key] : a[key] + (b[key] - a[key]) * f);
}

// 14.3 → « 14,3 » (virgule française), pour l'affichage au dixième.
export const tenth = (v) => (v == null ? '–' : (Math.round(v * 10) / 10).toFixed(1).replace('.', ','));

const FR_DAYS = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
const dayName = (date) => FR_DAYS[new Date(date + 'T12:00:00Z').getUTCDay()];

// Résumé plat, facile à lire pour KWGT ($wg(url, json, ".temp")$) et le widget Android.
export function buildWidget(fc) {
  const cur = fc.hours[0] || {};
  const today = fc.days[0] || {};
  const nextHours = [];
  for (let i = 1; i < fc.hours.length && nextHours.length < 6; i += 2) {
    const h = fc.hours[i];
    nextHours.push({ t: `${+h.time.slice(11, 13)}h`, temp: r0(h.temp), code: h.code, isDay: h.isDay, icon: codeEmoji(h.code, h.isDay), pop: h.pop ?? 0, wind: h.wind, gust: h.gust, dir: dirLabel(h.dir), dirDeg: h.dir });
  }
  const label = (i) => (i === 0 ? 'Auj.' : i === 1 ? 'Dem.' : dayName(fc.days[i].date));
  // Tard le soir, la journée en cours n'a presque plus d'heures : min/max sur les 24 h à venir.
  const remaining = fc.hours.filter((h) => h.time.slice(0, 10) === fc.now.slice(0, 10)).length;
  const span = remaining < 8 ? fc.hours.slice(0, 24) : fc.hours.filter((h) => h.time.slice(0, 10) === fc.now.slice(0, 10));
  const temps = span.map((h) => h.temp).filter((t) => t != null);
  const whenLabel = (w) => {
    const i = fc.days.findIndex((d) => d.date === w.start.slice(0, 10));
    return `${i >= 0 ? label(i) : ''} ${+w.start.slice(11, 13)}h–${+w.end.slice(11, 13) + 1}h`.trim();
  };
  return {
    place: fc.place,
    lat: fc.latitude,
    lon: fc.longitude,
    updated: fc.now.slice(11, 16).replace(':', 'h'),
    updatedIso: fc.generatedAt,
    // Au dixième (14.3) ; tempText = « 14,3 » prêt à afficher dans KWGT.
    temp: nowValue(fc, 'temp'),
    tempText: tenth(nowValue(fc, 'temp')),
    feels: r0(nowValue(fc, 'feels')),
    code: cur.code,
    isDay: cur.isDay,
    icon: codeEmoji(cur.code, cur.isDay),
    cond: codeLabel(cur.code, cur.isDay),
    wind: cur.wind,
    gust: cur.gust,
    windKmh: r0(kmh(cur.wind)),
    gustKmh: r0(kmh(cur.gust)),
    dir: dirLabel(cur.dir),
    dirDeg: cur.dir,
    pop: cur.pop ?? 0,
    rain: fc.rain?.text || '',
    min: temps.length ? r0(Math.min(...temps)) : r0(today.min),
    max: temps.length ? r0(Math.max(...temps)) : r0(today.max),
    confidence: cur.confidence,
    sea: fc.marine?.[0]?.sst != null ? r0(fc.marine[0].sst) : null,
    wave: fc.marine?.[0]?.wave != null ? r1(fc.marine[0].wave) : null,
    sources: fc.models.filter((m) => m.weight > 0).length,
    h: nextHours,
    sunrise: today.sunrise,
    sunset: today.sunset,
    moonrise: today.moonrise,
    moonset: today.moonset,
    moon: today.emoji,
    d: fc.days.slice(0, 7).map((d, i) => ({ day: label(i), date: d.date, sunrise: d.sunrise, sunset: d.sunset, min: r0(d.min), max: r0(d.max), code: d.code, icon: codeEmoji(d.code, true), pop: d.pop, wind: d.wind, gust: d.gust })),
    // 48 prochaines heures : le widget s'en sert pour se recaler sur l'heure actuelle et pour les alertes.
    chart: fc.hours.slice(0, 48).map((h) => ({ t: h.time, h: +h.time.slice(11, 13), code: h.code, isDay: h.isDay, temp: r1(h.temp), feels: r1(h.feels), wind: h.wind, gust: h.gust, dir: h.dir, pop: h.pop ?? 0, precip: h.precip ?? 0 })),
    alerts: fc.alerts || [],
    // Le vélo reste dans l'appli, et le bateau n'apparaît plus sur les widgets (natif et KWGT).
    sessions: (fc.activities || []).filter((a) => a.windows.length && a.id !== 'velo' && a.id !== 'bateau').map((a) => {
      const w = a.windows.find((x) => x.end >= fc.now.slice(0, 13) + ':00') || a.windows[0];
      return { id: a.id, emoji: a.emoji, label: a.label, when: whenLabel(w), score: w.score, wind: w.wind, gust: w.gust, dir: w.dir };
    }),
  };
}
