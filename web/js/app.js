import { codeEmoji, codeLabel, dirLabel, kmh, KMH, localKey } from './ensemble.js';
import { fetchAllOpenMeteo, fetchEnsemblePop, fetchNowcast, fetchMarine, fetchAgri, geocode, reverseGeocode, distanceKm } from './sources.js';
import { buildForecast, freshen, nowValue, tenth, applyObservation } from './forecast.js';
import { skyDay } from './astro.js';
import { buildAlerts, dayWord } from './alerts.js';
import { startScene, skyKind } from './scene.js';
import { beachFlag } from './activities.js';
import { dayPeriods, threeHourly, dayText } from './daydetail.js';
import { fetchElevations, ringPoints, detectMountain, fetchMountainHourly, buildMountain, mountainLinks, DANGER } from './mountain.js';
import { favoriteOf, findFavorite, samePlace, toggleFavorite, removeFavorite, moveFavorite } from './favorites.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r0 = (v) => (v == null ? '–' : Math.round(v));
const FR_DAYS = ['Dim.', 'Lun.', 'Mar.', 'Mer.', 'Jeu.', 'Ven.', 'Sam.'];

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage indisponible */ } },
};

let current = null;
let raw = null;

// Dernière mesure de la station Météo-France proche du lieu affiché, gardée par l'appli Android (null sur le site).
// Celle du widget (position du téléphone) ou celle relevée pour une ville favorite ou cherchée.
function readObservation(fc) {
  const app = window.MeteoApp;
  if (!app) return null;
  try {
    const json = app.observationNear && fc?.latitude != null ? app.observationNear(fc.latitude, fc.longitude) : app.observation?.();
    return JSON.parse(json || 'null');
  } catch { return null; }
}
// L'appli Android prévient quand une nouvelle mesure est arrivée.
window.onObservation = () => {
  if (!raw) return;
  const fc = applyObservation(raw, readObservation(raw));
  if (fc === current) return;
  current = fc;
  render(fc);
};

// ---------- Chargement ----------

// Lieux suivis par le serveur (prévision complète : Windguru, stations, vigilance).
let placesCache = null;
async function trackedPlaces() {
  if (!placesCache) placesCache = await fetch(`data/places.json?t=${Date.now()}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])).catch(() => []);
  return placesCache;
}

async function loadHome(path = 'data/') {
  const res = await fetch(`${path}forecast.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error('prévision du serveur indisponible');
  return res.json();
}

// Lieu montagneux ? Relief des environs ; si oui, grandeurs d'altitude et bulletin du massif (data/montagne.json).
async function loadMountain(lat, lon, tz) {
  const elev = await fetchElevations(ringPoints(lat, lon));
  if (!detectMountain(elev[0], elev.slice(1)).mountain) return null;
  const [hourly, bulletins] = await Promise.all([
    fetchMountainHourly(lat, lon, tz).catch(() => null),
    fetch(`data/montagne.json?t=${Date.now()}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  return buildMountain({ latitude: lat, longitude: lon, altitude: elev[0], ring: elev.slice(1), hourly, bulletins, nowKey: localKey(new Date(), tz) });
}

// Calcul dans le navigateur pour un autre lieu (sans Windguru ni vérification locale).
async function loadPlace(place) {
  const { latitude: lat, longitude: lon, timezone: tz } = place;
  const [om, pop, nowcast, marine, mountain] = await Promise.all([
    fetchAllOpenMeteo(lat, lon, tz),
    fetchEnsemblePop(lat, lon, tz).catch(() => ({})),
    fetchNowcast(lat, lon, tz).catch(() => null),
    fetchMarine(lat, lon, tz).catch(() => null),
    loadMountain(lat, lon, tz).catch(() => null),
  ]);
  if (!om.sources.length) throw new Error('aucun modèle disponible pour ce lieu');
  const fc = buildForecast({ config: { place: place.name, latitude: lat, longitude: lon, timezone: tz }, sources: om.sources, ensemblePop: pop, nowcast, marine, mountain, errors: om.errors });
  fc.local = true;
  fc.alerts = buildAlerts(fc);
  return fc;
}

// Autour du lieu principal, la prévision complète (Windguru, stations) reste la meilleure.
// Au-delà de 5 km (Bormes village, La Londe, Cavalière…), la prévision de l'endroit même est plus juste.
const HOME_RADIUS_KM = 5;

function locate(options) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('localisation indisponible'));
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

async function currentPosition() {
  try {
    // Position exacte (GPS) : à quelques km près, on tombait parfois sur la commune voisine.
    return await locate({ enableHighAccuracy: true, maximumAge: 2 * 60000, timeout: 10000 });
  } catch (e) {
    // Refusée : inutile d'insister. GPS trop lent (intérieur) : position approximative récente, sans attendre.
    if (e?.code === 1) throw e;
    return locate({ enableHighAccuracy: false, maximumAge: 30 * 60000, timeout: 5000 });
  }
}

// Mode « ma position » : ville où l'on se trouve, ou lieu principal si l'on est tout près.
async function gpsPlace() {
  const pos = await currentPosition();
  const here = { latitude: +pos.coords.latitude.toFixed(4), longitude: +pos.coords.longitude.toFixed(4) };
  // Près d'un lieu suivi (Le Lavandou, Cambrils…) : sa prévision complète.
  const near = (await trackedPlaces()).find((p) => distanceKm(here, p) <= HOME_RADIUS_KM);
  if (near) return { tracked: near.path };
  const cfg = await fetch('config.json').then((r) => r.json()).catch(() => null);
  if (cfg && distanceKm(here, cfg) <= HOME_RADIUS_KM) return null;
  const last = store.get('gpsName');
  // Nom de la commune redemandé dès 500 m de déplacement (les communes du littoral sont petites).
  const name = last && distanceKm(here, last) < 0.5 ? last.name : await reverseGeocode(here.latitude, here.longitude).catch(() => 'Ma position');
  store.set('gpsName', { ...here, name });
  return { name: `📍 ${name}`, ...here, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

async function load() {
  const btn = $('#refresh');
  btn.classList.add('spin');
  // Par défaut (aucun lieu choisi), l'appli suit la position du téléphone, comme le widget.
  let other = store.get('place') ?? { gps: true };
  if (other.home) other = null;
  const followGps = !!other?.gps;
  try {
    let fc;
    if (followGps) other = await gpsPlace().catch(() => store.get('gpsName') && { name: `📍 ${store.get('gpsName').name}`, ...store.get('gpsName'), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    if (other?.tracked) fc = await loadHome(other.tracked);
    else if (other) {
      fc = await loadPlace(other).catch(async (e) => {
        // Prévision de l'endroit impossible (réseau, modèles muets) : plutôt celle du lieu principal qu'un écran vide.
        if (!followGps) throw e;
        console.warn(`Prévision locale impossible (${e.message}) : lieu principal`);
        return loadHome();
      });
    } else {
      try { fc = await loadHome(); }
      catch (e) {
        // Pas encore de données serveur (première installation) : calcul direct dans le navigateur.
        const cfg = await fetch('config.json').then((r) => r.json()).catch(() => ({ place: 'Le Lavandou', latitude: 43.1375, longitude: 6.3683, timezone: 'Europe/Paris' }));
        fc = await loadPlace({ name: cfg.place, ...cfg });
      }
    }
    // Recalée sur l'heure actuelle si la dernière mise à jour du serveur date un peu.
    fc = freshen(fc);
    raw = fc;
    // Température mesurée par la station proche (appli Android avec une clé Météo-France).
    fc = applyObservation(fc, readObservation(fc));
    current = fc;
    render(fc);
    // Pas encore de mesure pour ce lieu (ville favorite, autre ville) : le téléphone la demande à la station
    // Météo-France la plus proche (15 km au plus), puis prévient la page (window.onObservation).
    if (!fc.obs && raw.latitude != null) window.MeteoApp?.measure?.(raw.latitude, raw.longitude);
  } catch (e) {
    renderFavButton(null);
    $('#hero').innerHTML = `<div class="skeleton">Impossible de charger la météo : ${esc(e.message)}</div>`;
  } finally {
    btn.classList.remove('spin');
  }
}

// ---------- Rendu ----------

function confColor(c) { return c >= 75 ? 'var(--good)' : c >= 50 ? 'var(--mid)' : 'var(--bad)'; }

function arrow(deg) {
  // La flèche indique où va le vent (direction d'origine + 180°).
  return deg == null ? '' : `<span class="arrow" style="transform:rotate(${(deg + 180) % 360}deg)">↑</span>`;
}

function render(fc) {
  $('#place-name').textContent = fc.place;
  renderFavButton(fc);
  const age = Math.round((Date.now() - Date.parse(fc.generatedAt)) / 60000);
  $('#updated').textContent = age < 1 ? 'à l\'instant' : age < 60 ? `il y a ${age} min` : `il y a ${Math.round(age / 60)} h`;
  renderAlerts(fc.alerts || []);
  renderHero(fc);
  renderMountain(fc);
  renderHourly(fc.hours.slice(0, 48));
  renderWind(fc.hours.slice(0, 30));
  renderSessions(fc);
  renderModels(fc);
  renderDays(fc);
  renderLinks(fc);
  renderSea(fc.marine);
  renderFlag(fc);
  renderHistory(fc);
  renderSources(fc);
  radar.center(fc.latitude, fc.longitude);
  // Loin de la mer, pas d'onglet vagues.
  $('#tab-waves').hidden = fc.coastal === false;
  if (fc.coastal === false && radar.kind === 'waves') radar.tab('rain');
  window.MeteoApp?.ready?.(fc.place, fc.days.length);
}

// Grande température au dixième : l'entier en grand, la décimale plus petite pour que ça tienne à côté de l'icône.
function heroTemp(t) {
  const [whole, dec] = tenth(t).split(',');
  return dec == null ? `${whole}°` : `${whole}<span class="dec">,${dec}</span>°`;
}

function renderHero(fc) {
  const h = fc.hours[0];
  // Tard le soir, min/max des 24 h à venir plutôt que de la fin de journée.
  const today = fc.hours.filter((x) => x.time.slice(0, 10) === fc.now.slice(0, 10));
  const span = (today.length < 8 ? fc.hours.slice(0, 24) : today).map((x) => x.temp).filter((t) => t != null);
  const d = { min: Math.min(...span), max: Math.max(...span) };
  const bars = (fc.rain?.slots || []).map((s) => `<span style="height:${Math.min(22, 3 + (s.precip || 0) * 10)}px" title="${s.time.slice(11)} : ${s.precip} mm"></span>`).join('');
  const banner = fc.local ? '<div class="banner" style="margin:6px 0 0">Lieu secondaire : modèles Open-Meteo seulement (Windguru et vérification locale sont réservés au lieu principal).</div>' : '';
  const sky = skyDay(fc.now.slice(0, 10), fc.latitude, fc.longitude, fc.timezone);
  $('#hero').innerHTML = `${banner}
    <div class="hero-main">
      <div>
        <div class="hero-cond">${codeLabel(h.code, h.isDay)}</div>
        <div class="hero-temp">${heroTemp(nowValue(fc, 'temp'))}</div>
        ${fc.obs ? `<div class="hero-obs" title="Température mesurée par la station Météo-France">Mesurée ${fc.obs.localTime.slice(11, 13)}h${fc.obs.localTime.slice(14, 16)} · ${esc(fc.obs.station)}</div>` : ''}
        <div class="hero-sub"><span>Ressenti <b>${r0(nowValue(fc, 'feels'))}°</b></span><span>↓ <b>${r0(d.min)}°</b> &nbsp;↑ <b>${r0(d.max)}°</b></span></div>
      </div>
      <div class="hero-icon" aria-label="${codeLabel(h.code, h.isDay)}">${['clear', 'partly'].includes(skyKind(h.code)) ? '' : codeEmoji(h.code, h.isDay)}</div>
    </div>
    ${fc.rain?.text ? `<div class="hero-rain">💧 ${esc(fc.rain.text)}<div class="rain-bars">${bars}</div></div>` : ''}
    <div class="hero-stats">
      <div class="stat"><small>Vent</small><b>${arrow(h.dir)} ${r0(kmh(h.wind))} <small style="display:inline;font-size:12px">km/h</small></b><small>${dirLabel(h.dir)} · raf. ${r0(kmh(h.gust))}</small></div>
      <div class="stat"><small>Pluie</small><b>${h.pop ?? 0} %</b><small>${h.precip ?? 0} mm/h</small></div>
      <div class="stat"><small>Fiabilité</small><b class="conf" style="color:${confColor(h.confidence)}"><i style="background:currentColor"></i><span style="color:var(--ink)">${h.confidence} %</span></b><small>${h.n} modèles</small></div>
    </div>
    ${skyLine(sky, fc.now)}`;
  // Ciel animé selon le temps qu'il fait : soleil, nuages, pluie, neige, éclairs, vent.
  startScene($('#hero'), { code: h.code, isDay: h.isDay, wind: h.wind, gust: h.gust, anchor: $('#hero .hero-icon') });
  paintSky($('#hero').dataset.sky, dayPhase(fc.now, sky));
}

// Tout l'écran prend la couleur du ciel (voir app.css), barres du téléphone comprises.
function paintSky(kind, phase) {
  const root = document.documentElement;
  root.dataset.sky = kind;
  if (phase) root.dataset.phase = phase; else delete root.dataset.phase;
  const css = getComputedStyle(root);
  const top = css.getPropertyValue('--sky-a').trim(), bottom = css.getPropertyValue('--sky-c').trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', top);
  try { window.MeteoApp?.setBars?.(top, bottom); } catch { /* ancienne version de l'appli */ }
}

const minutes = (hm) => (hm ? +hm.slice(0, 2) * 60 + +hm.slice(3, 5) : null);

// Aube et crépuscule : de 40 min avant à 50 min après le lever, de 50 min avant à 40 min après le coucher.
function dayPhase(now, k) {
  const t = minutes(now.slice(11, 16)), rise = minutes(k.sunrise), set = minutes(k.sunset);
  if (rise != null && t >= rise - 40 && t <= rise + 50) return 'dawn';
  if (set != null && t >= set - 50 && t <= set + 40) return 'dusk';
  return null;
}

const hh = (t) => (t ? t.replace(/^0/, '').replace(':', 'h') : '–');

// Course du soleil dans la journée (arc), puis la lune.
function skyLine(k, now) {
  const rise = minutes(k.sunrise), set = minutes(k.sunset), t = minutes(now.slice(11, 16));
  let arc = '';
  if (rise != null && set != null && set > rise) {
    const W = 360, H = 86, x0 = 18, x1 = W - 18, base = 64, top = 10;
    const pt = (f) => [x0 + f * (x1 - x0), base - (base - top) * Math.sin(Math.PI * f)];
    const path = (a, b) => Array.from({ length: 41 }, (_, i) => pt(a + ((b - a) * i) / 40)).map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const f = Math.max(0, Math.min(1, (t - rise) / (set - rise)));
    const up = t > rise && t < set;
    const [sx, sy] = pt(f);
    const len = set - rise;
    arc = `<svg class="sun-arc" viewBox="0 0 ${W} ${H}" role="img" aria-label="Soleil : lever ${hh(k.sunrise)}, coucher ${hh(k.sunset)}">
      <defs>
        <linearGradient id="arc-fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ffd27a" stop-opacity=".45"/><stop offset="1" stop-color="#ffd27a" stop-opacity="0"/></linearGradient>
        <radialGradient id="arc-sun"><stop offset="0" stop-color="#fff6c8"/><stop offset=".55" stop-color="#ffc53d"/><stop offset="1" stop-color="#ffc53d" stop-opacity="0"/></radialGradient>
      </defs>
      <line x1="4" x2="${W - 4}" y1="${base}" y2="${base}" stroke="rgb(255 255 255 / 25%)" stroke-dasharray="2 4"/>
      <path d="${path(0, 1)}" fill="none" stroke="rgb(255 255 255 / 28%)" stroke-width="1.5" stroke-dasharray="3 5"/>
      ${f > 0 ? `<path d="${path(0, f)}L${sx.toFixed(1)},${base}L${x0},${base}Z" fill="url(#arc-fill)"/><path d="${path(0, f)}" fill="none" stroke="#ffd27a" stroke-width="2.5" stroke-linecap="round"/>` : ''}
      ${up ? `<circle cx="${sx}" cy="${sy}" r="14" fill="url(#arc-sun)"/><circle cx="${sx}" cy="${sy}" r="5.5" fill="#fff3c4"/>` : ''}
      <text x="${x0}" y="${H - 4}" text-anchor="start">↑ <tspan class="big">${hh(k.sunrise)}</tspan></text>
      <text x="${W / 2}" y="${H - 4}" text-anchor="middle">${Math.floor(len / 60)} h ${String(len % 60).padStart(2, '0')} de jour</text>
      <text x="${x1}" y="${H - 4}" text-anchor="end"><tspan class="big">${hh(k.sunset)}</tspan> ↓</text>
    </svg>`;
  }
  return `<div class="hero-sky">${arc}
    <div class="sky-moon">${k.emoji} <span>Lune ${k.name.toLowerCase()} (${k.moonLit} %) · lever <b>${hh(k.moonrise)}</b> · coucher <b>${hh(k.moonset)}</b></span></div>
  </div>`;
}

// Couleur d'une température (froid bleu → chaud rouge), pour la courbe et les barres des 10 jours.
function tempColor(t) {
  const stops = [[-5, [165, 216, 255]], [5, [116, 192, 252]], [10, [99, 230, 190]], [15, [192, 235, 117]], [20, [255, 212, 59]], [25, [255, 169, 77]], [30, [255, 107, 107]], [36, [230, 73, 128]]];
  if (t == null) return '#fff';
  let i = stops.findIndex(([k]) => k > t);
  if (i === -1) return `rgb(${stops.at(-1)[1]})`;
  if (i === 0) return `rgb(${stops[0][1]})`;
  const [k0, c0] = stops[i - 1], [k1, c1] = stops[i];
  const f = (t - k0) / (k1 - k0);
  return `rgb(${c0.map((c, j) => Math.round(c + (c1[j] - c) * f)).join(',')})`;
}

// 48 h : une colonne par heure, et la courbe des températures qui court derrière les valeurs.
function renderHourly(hours) {
  const COL = 56, LIFT = 28;
  const temps = hours.map((h) => h.temp).filter((t) => t != null);
  const lo = Math.min(...temps), hi = Math.max(...temps);
  const off = (t) => (t == null ? LIFT : Math.round((1 - (t - lo) / (hi - lo || 1)) * LIFT));
  const pts = hours.map((h, i) => [i * COL + COL / 2, off(h.temp) + 26, h.temp]).filter((p) => p[2] != null);
  // Courbe lissée (Catmull-Rom → Bézier).
  let d = pts.length ? `M${pts[0][0]},${pts[0][1]}` : '';
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0]},${p2[1]}`;
  }
  const W = hours.length * COL, H = 62;
  const stops = pts.filter((_, i) => i % 3 === 0).map((p) => `<stop offset="${(p[0] / W).toFixed(3)}" stop-color="${tempColor(p[2])}"/>`).join('');
  const curve = pts.length > 1 ? `<svg class="hourly-curve" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <defs><linearGradient id="tc" x1="0" x2="${W}" y1="0" y2="0" gradientUnits="userSpaceOnUse">${stops}</linearGradient>
      <linearGradient id="tf" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
      <path d="${d}L${pts.at(-1)[0]},${H}L${pts[0][0]},${H}Z" fill="url(#tf)"/>
      <path d="${d}" fill="none" stroke="url(#tc)" stroke-width="2.5" stroke-linecap="round"/>
      ${pts.map((p) => `<circle cx="${p[0]}" cy="${p[1]}" r="2.5" fill="${tempColor(p[2])}"/>`).join('')}
    </svg>` : '';
  $('#hourly').innerHTML = `<div class="hourly-track">${curve}${hours.map((h, i) => `
    <div class="hour ${i === 0 ? 'now' : h.isDay ? '' : 'night'}">
      <div class="h">${i === 0 ? 'Maint.' : `${+h.time.slice(11, 13)}h`}</div>
      <div class="e">${codeEmoji(h.code, h.isDay)}</div>
      <div class="t"><span style="margin-top:${off(h.temp)}px">${r0(h.temp)}°</span></div>
      <div class="p">${h.pop >= 15 ? `${h.pop} %` : ''}</div>
      <div class="w">${arrow(h.dir)} ${r0(kmh(h.wind))}</div>
    </div>`).join('')}</div>`;
}

// Échelle de couleurs proche de Windguru (nœuds).
function windColor(kn) {
  const stops = [[0, [255, 255, 255]], [5, [200, 245, 255]], [9, [120, 230, 160]], [13, [170, 240, 70]], [17, [255, 240, 60]], [21, [255, 170, 40]], [25, [255, 80, 60]], [30, [230, 40, 160]], [38, [150, 60, 220]]];
  if (kn == null) return 'transparent';
  let i = stops.findIndex(([k]) => k > kn);
  if (i === -1) return `rgb(${stops.at(-1)[1]})`;
  if (i === 0) i = 1;
  const [k0, c0] = stops[i - 1], [k1, c1] = stops[i];
  const f = (kn - k0) / (k1 - k0);
  return `rgb(${c0.map((c, j) => Math.round(c + (c1[j] - c) * f)).join(',')})`;
}

function renderWind(hours) {
  const cell = (v) => `<td style="background:${windColor(v)};color:#111">${r0(kmh(v))}</td>`;
  $('#wind').innerHTML = `<table>
    <tr><th>Heure</th>${hours.map((h) => `<td>${+h.time.slice(11, 13)}h</td>`).join('')}</tr>
    <tr><th>Vent</th>${hours.map((h) => cell(h.wind)).join('')}</tr>
    <tr><th>Rafales</th>${hours.map((h) => cell(h.gust)).join('')}</tr>
    <tr><th>Dir.</th>${hours.map((h) => `<td title="${dirLabel(h.dir)}">${arrow(h.dir)}</td>`).join('')}</tr>
    <tr><th>Écart</th>${hours.map((h) => `<td style="color:var(--muted)">±${r0(kmh(h.windSpread))}</td>`).join('')}</tr>
  </table>`;
}

function renderDays(fc) {
  const all = fc.days.filter((d) => d.min != null);
  const lo = Math.min(...all.map((d) => d.min)), hi = Math.max(...all.map((d) => d.max));
  const open = new Set([...document.querySelectorAll('#days details[open]')].map((e) => e.dataset.date));
  const nowT = all[0]?.date === fc.now.slice(0, 10) ? fc.hours[0]?.temp : null;
  $('#days').innerHTML = all.map((d, i) => {
    const date = new Date(d.date + 'T12:00Z');
    const name = i === 0 ? 'Auj.' : i === 1 ? 'Dem.' : FR_DAYS[date.getUTCDay()];
    const left = ((d.min - lo) / (hi - lo || 1)) * 100, width = ((d.max - d.min) / (hi - lo || 1)) * 100;
    return `<details class="day-wrap" data-date="${d.date}"${open.has(d.date) ? ' open' : ''}><summary class="day">
      <div class="name">${name}<small>${date.getUTCDate()}/${date.getUTCMonth() + 1}</small></div>
      <div class="e">${codeEmoji(d.code, true)}</div>
      <div class="range"><span style="left:${left}%;width:${Math.max(width, 3)}%;--c0:${tempColor(d.min)};--c1:${tempColor(d.max)}"></span>${i === 0 && nowT != null ? `<i class="now" style="left:${Math.min(100, Math.max(0, ((nowT - lo) / (hi - lo || 1)) * 100))}%"></i>` : ''}</div>
      <div class="temps"><span class="lo">${r0(d.min)}°</span><span>${r0(d.max)}°</span></div>
      <div class="meta">
        <span class="${d.pop >= 30 ? 'wet' : ''}">💧 ${d.pop} %${d.precip >= 0.5 ? ` · ${d.precip} mm` : ''}</span>
        <span>${arrow(d.dir)} ${r0(kmh(d.wind))} km/h (${r0(kmh(d.gust))})</span>
        <span class="conf"><i style="background:${confColor(d.confidence)}"></i>${d.confidence} %</span>
        ${d.sunrise ? `<span class="sky">☀️ ${hh(d.sunrise)}–${hh(d.sunset)} · ${d.emoji}</span>` : ''}
        <span class="more">détail ▾</span>
      </div>
    </summary><div class="day-detail">${dayDetail(fc, d.date)}</div></details>`;
  }).join('');
  agri.fc = fc;
  agri.load(fc);
}

// Détail d'un jour : résumé par moment, tableau toutes les 3 h, données agricoles (remplies à part).
function dayDetail(fc, date) {
  const periods = dayPeriods(fc.hours, fc.marine, date);
  const rows = threeHourly(fc.hours, fc.marine, date);
  if (!rows.length) return '<p class="explain">Pas de détail horaire pour ce jour.</p>';
  const sea = rows.some((r) => r.wave != null);
  const cell = (v) => `<td style="background:${windColor(v)};color:#111">${r0(kmh(v))}</td>`;
  return `<ul class="day-text">${dayText(periods).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    <div class="wind-table"><table>
      <tr><th>Heure</th>${rows.map((r) => `<td>${r.hour}h</td>`).join('')}</tr>
      <tr><th>Temps</th>${rows.map((r) => `<td class="e">${codeEmoji(r.code, r.isDay)}</td>`).join('')}</tr>
      <tr><th>Temp.</th>${rows.map((r) => `<td><b>${r0(r.temp)}°</b></td>`).join('')}</tr>
      <tr><th>Ressenti</th>${rows.map((r) => `<td style="color:var(--muted)">${r0(r.feels)}°</td>`).join('')}</tr>
      <tr><th>Pluie mm</th>${rows.map((r) => `<td class="${r.precip >= 0.3 ? 'wet' : ''}">${r.precip ? r.precip : '–'}</td>`).join('')}</tr>
      <tr><th>Risque %</th>${rows.map((r) => `<td class="${r.pop >= 30 ? 'wet' : ''}">${r.pop ?? '–'}</td>`).join('')}</tr>
      <tr><th>Vent</th>${rows.map((r) => cell(r.wind)).join('')}</tr>
      <tr><th>Rafales</th>${rows.map((r) => cell(r.gust)).join('')}</tr>
      <tr><th>Dir.</th>${rows.map((r) => `<td title="${dirLabel(r.dir)}">${arrow(r.dir)}<small>${dirLabel(r.dir)}</small></td>`).join('')}</tr>
      ${sea ? `<tr><th>Vagues</th>${rows.map((r) => `<td>${r.wave == null ? '–' : r.wave.toFixed(1)}</td>`).join('')}</tr>` : ''}
      <tr><th>Nuages %</th>${rows.map((r) => `<td>${r.cloud == null ? '–' : r0(r.cloud)}</td>`).join('')}</tr>
      <tr><th>Humidité %</th>${rows.map((r) => `<td>${r.rh == null ? '–' : r0(r.rh)}</td>`).join('')}</tr>
      <tr><th>Fiabilité</th>${rows.map((r) => `<td><i class="dot" style="background:${confColor(r.confidence)}"></i>${r.confidence ?? '–'}</td>`).join('')}</tr>
    </table></div>
    <div class="agri" data-agri="${date}"></div>`;
}

// Données agricoles (Open-Meteo) : ensoleillement, évapotranspiration, UV, sol. Chargées une fois par lieu.
const agri = {
  key: null, data: null, at: 0, pending: null,
  async load(fc) {
    const key = `${fc.latitude},${fc.longitude}`;
    // Nouveau lieu, échec précédent (données vides) ou données de plus d'une heure : on recharge.
    const stale = this.key !== key || !this.data || !Object.keys(this.data).length || Date.now() - this.at > 3600000;
    if (stale && this.pending !== key) {
      this.pending = key;
      const data = await fetchAgri(fc.latitude, fc.longitude, fc.timezone).catch(() => null);
      if (this.pending === key) this.pending = null;
      const cur = `${this.fc?.latitude},${this.fc?.longitude}`;
      if (cur !== key) return; // lieu changé entre-temps : ces données ne sont plus les bonnes
      if (data) { this.key = key; this.data = data; this.at = Date.now(); }
    }
    if (this.key !== key || !this.data) return;
    document.querySelectorAll('[data-agri]').forEach((el) => {
      const a = this.data[el.dataset.agri];
      if (!a) return;
      const parts = [
        a.sun != null && `☀️ ${a.sun} h de soleil`,
        a.rainHours != null && a.rainHours > 0 && `🌧 ${a.rainHours} h de pluie`,
        a.et0 != null && `💦 évapotranspiration ${a.et0.toFixed(1)} mm`,
        a.uv != null && `UV ${Math.round(a.uv)}`,
        a.soil != null && `🌱 sol ${Math.round(a.soil * 100)} % d'eau`,
        a.soilTemp != null && `sol ${Math.round(a.soilTemp)}°`,
      ].filter(Boolean);
      el.innerHTML = parts.length ? `<small>Agricole</small> ${parts.map((p) => `<span>${p}</span>`).join('')}` : '';
    });
  },
};

// Bulletins officiels et cartes utiles autour du lieu affiché.
function renderLinks(fc) {
  const lat = fc.latitude.toFixed(3), lon = fc.longitude.toFixed(3);
  const spain = fc.timezone === 'Europe/Madrid';
  const groups = [
    fc.coastal !== false && ['🌊 Mer', [
      spain
        ? ['Bulletin maritime AEMET', 'https://www.aemet.es/es/eltiempo/prediccion/maritima']
        : ['Météo marine Météo-France (bulletins côtiers)', 'https://meteofrance.com/meteo-marine'],
      !spain && distanceKm(fc, { latitude: 43.12, longitude: 5.93 }) < 60 && ['Bulletin détaillé de Toulon (Météo Consult)', 'https://marine.meteoconsult.fr/meteo-marine/bulletin-detaille/port-62/previsions-meteo-toulon-aujourdhui'],
      fc.windguru?.spotId && [`Windguru${fc.windguru.spotName ? ` – ${fc.windguru.spotName}` : ''}`, `https://www.windguru.cz/${fc.windguru.spotId}`],
      ['Vagues et houle (Windy)', `https://www.windy.com/?waves,${lat},${lon},9`],
    ]],
    fc.mountain && ['⛰️ Montagne', mountainLinks(fc)],
    ['🌧 Radars', [
      spain ? ['Radar Meteocat (Catalogne)', 'https://www.meteo.cat/observacions/radar'] : ['Pluie en direct (Météo-France)', 'https://meteofrance.com/images-radar'],
      spain && ['Radar AEMET', 'https://www.aemet.es/es/eltiempo/observacion/radar'],
      ['Orages et éclairs (Blitzortung)', `https://map.blitzortung.org/#8/${lat}/${lon}`],
      ['Vent animé (Windy)', `https://www.windy.com/?wind,${lat},${lon},9`],
    ]],
    ['🌱 Agricole', [
      ['Météo agricole (Terre-net, une partie réservée aux abonnés)', 'https://www.terre-net.fr/meteo-agricole'],
    ]],
  ];
  const note = '<p class="explain">Ensoleillement, évapotranspiration, UV et humidité du sol sont aussi dans le détail de chaque jour (10 jours).</p>';
  $('#links').innerHTML = groups.filter(Boolean).map(([title, items]) => `<div class="link-group"><h3 class="sub">${title}</h3>
    ${items.filter(Boolean).map(([label, url]) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)} ↗</a>`).join('')}</div>`).join('') + note;
}

function renderAlerts(alerts) {
  $('#alerts').hidden = !alerts.length;
  $('#alerts').innerHTML = alerts.map((a) => `<div class="alert l${a.level}"><b>${esc(a.title)}</b><small>${esc(a.text || '')}</small></div>`).join('');
}

function scoreColor(sc) {
  if (sc >= 75) return 'var(--good)';
  if (sc >= 50) return 'var(--mid)';
  if (sc >= 25) return 'color-mix(in srgb, var(--mid) 35%, var(--line))';
  return 'var(--line)';
}

function renderSessions(fc) {
  const acts = fc.activities || [];
  $('#sessions-card').hidden = !acts.length;
  $('#sessions').innerHTML = acts.map((a) => {
    const wins = a.windows.map((w) => `<span class="win ${w.score < 75 ? 'mid' : ''}">${dayWord(w.start, fc.now)} ${+w.start.slice(11, 13)}h–${+w.end.slice(11, 13) + 1}h
      <small>· ${a.id === 'baignade' || a.id === 'balade' ? `${w.score}/100` : a.id === 'velo' ? `${w.score}/100 · ${r0(kmh(w.wind))} km/h ${w.dir}` : `${r0(kmh(w.wind))} km/h ${w.dir}`}${w.notes.length ? ` · ${esc(w.notes.join(', '))}` : ''}</small></span>`).join('');
    // Bandeau 5 jours : une case par heure, couleur selon le score.
    const strip = a.scores.slice(0, 120).map((sc, i) => `<i style="background:${scoreColor(sc)}" title="${fc.hours[i]?.time.slice(5, 13).replace('T', ' ')}h : ${sc}"></i>`).join('');
    return `<div class="act"><div class="ico">${a.emoji}</div><div class="name">${a.label}</div>
      <div class="strip">${strip}</div>
      <div class="wins">${wins || `<span class="none">Pas de bon créneau dans les 5 jours${a.why?.length ? ` (${esc(a.why.join(', '))})` : ''}</span>`}</div></div>`;
  }).join('');
}

function renderModels(fc) {
  // Les modèles Windguru sont regroupés par famille (GFS, ICON…) pour rester lisibles : on garde les mieux pondérés.
  const models = fc.models.filter((m) => m.wind?.length).slice(0, 12);
  const idx = [];
  for (let i = 0; i < Math.min(48, fc.hours.length); i += 3) idx.push(i);
  const head = idx.map((i) => {
    const t = fc.hours[i].time;
    return `<td>${+t.slice(11, 13) === 0 || i === 0 ? `<b>${dayWord(t, fc.now).slice(0, 3)}</b> ` : ''}${+t.slice(11, 13)}h</td>`;
  }).join('');
  const row = (label, vals) => `<tr><th>${esc(label)}</th>${idx.map((i) => {
    const v = vals[i];
    return `<td style="background:${windColor(v)};color:#111">${r0(kmh(v))}</td>`;
  }).join('')}</tr>`;
  $('#models-cmp').innerHTML = `<table><tr><th></th>${head}</tr>
    ${row('Combiné', fc.hours.map((h) => h.wind))}
    ${models.map((m) => row(m.label.replace('Windguru ', 'WG '), m.wind)).join('')}
  </table>`;
}

function renderFlag(fc) {
  const f = beachFlag(fc.hours[0], fc.marine?.[0], fc.shoreFacing);
  $('#flag').hidden = !f || !fc.marine?.length || fc.coastal === false;
  if (!f) return;
  $('#flag').className = `flag f${f.level}`;
  $('#flag').innerHTML = `<i></i><div><b>Drapeau estimé : ${f.color}</b> · ${f.label}${f.why.length ? ` (${esc(f.why.join(', '))})` : ''}
    <small>Estimation d'après la mer et le vent, pas le drapeau officiel des sauveteurs.</small></div>`;
}

// Bulletin montagne : risque d'avalanche du massif, isotherme 0 °C, limite pluie-neige, neige, vent en altitude.
function renderMountain(fc) {
  const m = fc.mountain;
  $('#mountain-card').hidden = !m;
  if (!m) return;
  const today = fc.now.slice(0, 10);
  const days = (m.days || []).filter((d) => d.date >= today).slice(0, 5);
  const d0 = days[0] || {};
  const b = m.bulletin;
  const alt = (v) => (v == null ? '–' : `${Math.round(v).toLocaleString('fr-FR')} m`);
  const wind = (v, dir) => (v == null ? '–' : `${arrow(dir)} ${r0(kmh(v))}`);
  $('#mountain-hint').textContent = `${alt(m.altitude)}${m.massif ? ` · massif ${m.massif.name}` : ''}`;
  let danger;
  if (b?.danger) {
    const d = DANGER[b.danger];
    const split = b.high && b.low && b.high !== b.low && b.altitude ? `${b.high} au-dessus de ${alt(b.altitude)}, ${b.low} en dessous · ` : '';
    const when = b.date ? `${+b.date.slice(8, 10)}/${+b.date.slice(5, 7)}` : '';
    danger = `<div class="aval"><b class="lvl${b.danger >= 5 ? ' l5' : ''}" style="background:${d.color}">${b.danger}</b><div>
      <b>Risque d'avalanche ${d.label}</b> · ${esc(m.massif?.name || '')}
      <small>${split}bulletin ${when ? `du ${when} ` : ''}(${esc(b.source || 'Météo-France')})</small></div></div>
      ${b.summary ? `<p class="explain">${esc(b.summary)}</p>` : ''}`;
  } else {
    danger = `<div class="aval none"><b class="lvl">–</b><div><b>Pas de bulletin d'avalanche en cours</b>
      <small>${m.massif ? `Météo-France publie celui du massif ${esc(m.massif.name)} en saison, de décembre à avril environ.` : 'Lieu hors des massifs suivis par Météo-France : voir la carte européenne dans « Bulletins et radars ».'}</small></div></div>`;
  }
  $('#mountain').innerHTML = `${danger}
    <div class="mtn-stats">
      <div class="stat"><small>Isotherme 0 °C</small><b>${alt(d0.freezing)}</b><small>${d0.freezingMin != null ? `${alt(d0.freezingMin)} à ${alt(d0.freezingMax)}` : ''}</small></div>
      <div class="stat"><small>Pluie-neige</small><b>${alt(d0.rainSnow)}</b><small>${d0.rainSnow != null ? (d0.rainSnow <= m.altitude ? 'neige jusqu\'ici' : 'pluie ici') : ''}</small></div>
      <div class="stat"><small>Neige au sol</small><b>${d0.snowDepth == null ? '–' : `${d0.snowDepth} cm`}</b><small>${d0.snowfall ? `+${r0(d0.snowfall)} cm aujourd'hui` : 'pas de chute prévue'}</small></div>
    </div>
    ${days.length ? `<div class="wind-table"><table>
      <tr><th></th>${days.map((d) => `<td><b>${d.date === today ? 'Auj.' : FR_DAYS[new Date(d.date + 'T12:00Z').getUTCDay()]}</b></td>`).join('')}</tr>
      <tr><th>Iso 0 °C</th>${days.map((d) => `<td>${alt(d.freezing)}</td>`).join('')}</tr>
      <tr><th>Pluie-neige</th>${days.map((d) => `<td>${alt(d.rainSnow)}</td>`).join('')}</tr>
      <tr><th>Neige cm</th>${days.map((d) => `<td class="${d.snowfall >= 1 ? 'wet' : ''}">${d.snowfall >= 0.5 ? r0(d.snowfall) : '–'}</td>`).join('')}</tr>
      <tr><th>Vent 1 500 m</th>${days.map((d) => `<td>${wind(d.wind1500, d.dir1500)}</td>`).join('')}</tr>
      <tr><th>Vent 3 000 m</th>${days.map((d) => `<td>${wind(d.wind3000, d.dir3000)}</td>`).join('')}</tr>
      <tr><th>Temp. 3 000 m</th>${days.map((d) => `<td>${d.temp3000 == null ? '–' : `${d.temp3000}°`}</td>`).join('')}</tr>
    </table></div>` : ''}
    <p class="explain">Vent en km/h, maximum de la journée. Pluie ou neige est décidée heure par heure d'après la limite pluie-neige${b?.meteo?.length ? ' du bulletin Météo-France' : ' (isotherme 0 °C moins 300 m)'} et l'altitude du lieu. En montagne, les modèles à maille fine (AROME) comptent davantage.</p>`;
}

function renderSea(marine) {
  const m = marine?.find((x) => x.wave != null || x.sst != null);
  $('#sea-card').hidden = !m;
  if (!m) return;
  const maxWave = Math.max(...marine.slice(0, 24).map((x) => x.wave || 0));
  $('#sea').innerHTML = `
    <div class="stat"><small>Eau</small><b>${m.sst != null ? `${m.sst.toFixed(1)}°` : '–'}</b></div>
    <div class="stat"><small>Vagues</small><b>${m.wave != null ? `${m.wave.toFixed(1)} m` : '–'}</b><small>${m.period ? `${Math.round(m.period)} s · ` : ''}${dirLabel(m.waveDir)}</small></div>
    <div class="stat"><small>Houle</small><b>${m.swell != null ? `${m.swell.toFixed(1)} m` : '–'}</b><small>${m.swellPeriod ? `${Math.round(m.swellPeriod)} s · ` : ''}${dirLabel(m.swellDir)} · max 24 h ${maxWave.toFixed(1)} m</small></div>`;
  // Par jour : vagues max, houle, température de l'eau.
  const byDay = new Map();
  for (const x of marine) {
    const d = x.time.slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(x);
  }
  const days = [...byDay.entries()].slice(0, 6);
  const max = (xs, k) => Math.max(...xs.map((x) => x[k] ?? 0));
  const avg = (xs, k) => { const v = xs.map((x) => x[k]).filter((y) => y != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const cell = (v, d = 1) => `<td>${v == null ? '–' : v.toFixed(d)}</td>`;
  $('#sea-days').innerHTML = `<table>
    <tr><th></th>${days.map(([d]) => `<td><b>${FR_DAYS[new Date(d + 'T12:00Z').getUTCDay()]}</b></td>`).join('')}</tr>
    <tr><th>Vagues max</th>${days.map(([, xs]) => cell(max(xs, 'wave'))).join('')}</tr>
    <tr><th>Houle max</th>${days.map(([, xs]) => cell(max(xs, 'swell'))).join('')}</tr>
    <tr><th>Eau</th>${days.map(([, xs]) => cell(avg(xs, 'sst'))).join('')}</tr>
  </table>`;
}

// Deux courbes (prévu / mesuré) pour une grandeur sur les dernières heures.
function lineChart(points, key, unit) {
  const pts = points.filter((p) => p.obs[key] != null || p.fc?.[key] != null);
  if (pts.length < 2) return '';
  const W = Math.max(280, $('#history').clientWidth || 600), H = 110, padL = 30, padR = 8, padT = 14, padB = 18;
  const vals = pts.flatMap((p) => [p.obs[key], p.fc?.[key]]).filter((v) => v != null);
  const lo = Math.floor(Math.min(...vals) - 1), hi = Math.ceil(Math.max(...vals) + 1);
  const t0 = Date.parse(pts[0].time + ':00Z'), t1 = Date.parse(pts.at(-1).time + ':00Z');
  const x = (p) => padL + ((Date.parse(p.time + ':00Z') - t0) / (t1 - t0 || 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - (v - lo) / (hi - lo || 1)) * (H - padT - padB);
  const path = (get) => {
    let d = '', pen = false;
    for (const p of pts) {
      const v = get(p);
      if (v == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(p).toFixed(1)},${y(v).toFixed(1)}`; pen = true;
    }
    return d;
  };
  const ticks = pts.filter((p) => +p.time.slice(11, 13) % 12 === 0).map((p) => `<text x="${x(p)}" y="${H - 4}" text-anchor="middle">${+p.time.slice(11, 13)}h</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${unit} prévu et mesuré">
    <text x="2" y="10">${unit}</text>
    <line x1="${padL}" x2="${W - padR}" y1="${y(lo + 1)}" y2="${y(lo + 1)}" stroke="var(--line)"/><text x="${padL - 4}" y="${y(lo + 1) + 3}" text-anchor="end">${lo + 1}</text>
    <line x1="${padL}" x2="${W - padR}" y1="${y(hi - 1)}" y2="${y(hi - 1)}" stroke="var(--line)"/><text x="${padL - 4}" y="${y(hi - 1) + 3}" text-anchor="end">${hi - 1}</text>
    <path d="${path((p) => p.fc?.[key])}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-dasharray="5 4"/>
    <path d="${path((p) => p.obs[key])}" fill="none" stroke="var(--warm)" stroke-width="2.2"/>
    ${ticks}
  </svg>`;
}

function renderHistory(fc) {
  const hist = fc.history || [];
  const hasPairs = hist.some((p) => p.fc);
  $('#history-card').hidden = fc.local || !hist.length;
  if (fc.local || !hist.length) return;
  const b = fc.scores?.blend;
  const models = (fc.scores?.models || []).filter((m) => m.temp?.n >= 10);
  const best = (k) => models.reduce((m, x) => (x[k] && (!m || x[k].mae < m[k].mae) ? x : m), null);
  const bt = best('temp'), bw = best('wind');
  const stat = (label, val, sub) => `<div class="stat"><small>${label}</small><b>${val}</b><small>${sub}</small></div>`;
  $('#history-stats').innerHTML = [
    stat('Erreur temp.', b?.temp ? `±${b.temp.mae.toFixed(1)}°` : '…', bt ? `meilleur : ${esc(bt.label)} ±${bt.temp.mae.toFixed(1)}°` : 'en cours de mesure'),
    stat('Erreur vent', b?.wind ? `±${(b.wind.mae * KMH).toFixed(1)} km/h` : '…', bw ? `meilleur : ${esc(bw.label)} ±${(bw.wind.mae * KMH).toFixed(1)}` : 'en cours de mesure'),
    stat('Pluie', b?.precip ? `${Math.round(b.precip.accuracy * 100)} %` : '…', b?.precip ? 'heures bien prévues' : 'en cours de mesure'),
  ].join('');
  $('#history').innerHTML = (hasPairs ? '' : '<p class="explain">Les premières comparaisons apparaîtront quelques heures après la mise en route.</p>')
    + lineChart(hist, 't', '°C') + lineChart(hist.map((p) => ({ ...p, obs: { ...p.obs, w: kmh(p.obs.w) }, fc: p.fc && { ...p.fc, w: kmh(p.fc.w) } })), 'w', 'Vent km/h');
  const st = fc.scores?.stations || [];
  $('#history-src').textContent = st.length
    ? `Mesures : stations ${fc.scores.network || 'Météo-France'} ${st.map((s) => `${s.name.toLowerCase().replace(/(^|[\s-])\S/g, (c) => c.toUpperCase())} (${s.km} km)`).join(', ')}, complétées par l'aéroport ${fc.scores.station}.`
    : `Mesures : aéroport ${fc.scores?.station ?? ''}.`;
}

function renderSources(fc) {
  const scores = Object.fromEntries((fc.scores?.models || []).map((m) => [m.id, m]));
  const maxW = Math.max(...fc.models.map((m) => m.weight || 0), 1);
  const verif = fc.scores
    ? ` Les modèles sont comparés en continu aux mesures des stations proches (${fc.scores.observations} relevés) : ceux qui se trompent le moins chez toi gagnent du poids, et leurs biais sont corrigés, y compris selon le régime de vent (mistral, vent d'est…). Colonnes : erreur moyenne mesurée, et part des heures où la pluie était bien prévue.`
    : '';
  $('#explain').innerHTML = `Chaque valeur est une moyenne pondérée de ${fc.models.length} modèles. Les modèles fins de Météo-France (AROME) pèsent le plus à courte échéance, ECMWF à plus long terme, et les modèles Windguru pèsent environ 40 % du vent.${verif}`;
  const fmt = (s, k, unit, scale = 1) => (s?.[k] ? `${(s[k].mae * scale).toFixed(1)} ${unit}<small>${s[k].n} comp.</small>` : '<small>en cours</small>');
  $('#sources').innerHTML = `<table>
    <tr><th>Modèle</th><th>Poids</th><th class="num">Temp.</th><th class="num">Vent</th><th class="num">Pluie</th></tr>
    ${fc.models.map((m) => `<tr>
      <td>${esc(m.label)}<small>${esc(m.provider || '')}</small></td>
      <td style="width:22%"><div class="wbar" style="width:${(m.weight / maxW) * 100}%"></div><small>${m.weight} %</small></td>
      <td class="num">${fc.local ? '–' : fmt(scores[m.id], 'temp', '°')}</td>
      <td class="num">${fc.local ? '–' : fmt(scores[m.id], 'wind', 'km/h', KMH)}</td>
      <td class="num">${fc.local || !scores[m.id]?.precip ? '–' : `${Math.round(scores[m.id].precip.accuracy * 100)} %`}</td>
    </tr>`).join('')}
  </table>`;
  const errs = fc.errors || [];
  $('#errors').hidden = !errs.length;
  $('#errors ul').innerHTML = errs.map((e) => `<li>${esc(e)}</li>`).join('');
}

// ---------- Radar RainViewer ----------

const radar = {
  map: null, layers: [], frames: [], idx: 0, timer: null,
  async init() {
    if (!window.L) return;
    this.map = L.map('radar', { zoomControl: true, attributionControl: true }).setView([43.14, 6.37], 8);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 12, attribution: '© OpenStreetMap' }).addTo(this.map);
    this.marker = L.circleMarker([43.14, 6.37], { radius: 6, color: '#fff', weight: 2, fillColor: '#e8590c', fillOpacity: 1 }).addTo(this.map);
    try {
      const data = await fetch('https://api.rainviewer.com/public/weather-maps.json').then((r) => r.json());
      this.frames = [...(data.radar?.past || []), ...(data.radar?.nowcast || [])].map((f) => ({ ...f, future: (data.radar?.nowcast || []).includes(f) }));
      this.layers = this.frames.map((f) => L.tileLayer(`${data.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`, { opacity: 0, maxNativeZoom: 7, maxZoom: 12, attribution: 'RainViewer' }));
      const pastCount = data.radar?.past?.length || this.frames.length;
      this.layers.forEach((l) => l.addTo(this.map));
      const slider = $('#radar-slider');
      slider.max = String(this.frames.length - 1);
      slider.oninput = () => this.show(+slider.value);
      $('#radar-play').onclick = () => this.toggle();
      this.show(pastCount - 1);
    } catch {
      $('#radar-time').textContent = 'radar indisponible';
    }
  },
  // Onglets vent et vagues : cartes animées Windy (modèle ECMWF), chargées seulement à la demande.
  tab(kind) {
    this.kind = kind;
    const map = kind !== 'rain';
    for (const k of ['rain', 'wind', 'waves']) { $(`#tab-${k}`).classList.toggle('on', k === kind); $(`#tab-${k}`).setAttribute('aria-selected', String(k === kind)); }
    $('#radar').hidden = map; $('#radar-controls').hidden = map; $('#wind-map').hidden = !map;
    $('#radar-time').textContent = kind === 'wind' ? 'vent en km/h (Windy)' : kind === 'waves' ? 'vagues en m (Windy)' : this.timeLabel || '';
    if (map && $('#wind-map').dataset.kind !== kind) {
      const lat = this.lat ?? 43.14, lon = this.lon ?? 6.37;
      const overlay = kind === 'waves' ? 'waves' : 'wind';
      $('#wind-map').dataset.kind = kind;
      $('#wind-map').innerHTML = `<iframe title="Carte ${kind === 'waves' ? 'des vagues' : 'du vent'}" loading="lazy" src="https://embed.windy.com/embed.html?type=map&location=coordinates&metricRain=mm&metricTemp=°C&metricWind=km/h&zoom=8&overlay=${overlay}&product=ecmwf&level=surface&lat=${lat}&lon=${lon}&detailLat=${lat}&detailLon=${lon}&marker=true"></iframe>`;
    }
    if (!map) this.map?.invalidateSize();
  },
  center(lat, lon) {
    if (this.lat !== lat || this.lon !== lon) { this.lat = lat; this.lon = lon; $('#wind-map').innerHTML = ''; delete $('#wind-map').dataset.kind; if (!$('#wind-map').hidden) this.tab(this.kind); }
    if (!this.map) return;
    this.map.setView([lat, lon], this.map.getZoom());
    this.marker.setLatLng([lat, lon]);
  },
  show(i) {
    if (!this.layers.length) return;
    this.layers[this.idx]?.setOpacity(0);
    this.idx = i;
    this.layers[i].setOpacity(0.75);
    $('#radar-slider').value = String(i);
    const f = this.frames[i];
    const t = new Date(f.time * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    this.timeLabel = `${t}${f.future ? ' (prévision)' : ''}`;
    if ($('#wind-map').hidden) $('#radar-time').textContent = this.timeLabel;
  },
  toggle() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; $('#radar-play').textContent = '▶ Animer'; return; }
    $('#radar-play').textContent = '⏸ Pause';
    this.timer = setInterval(() => this.show((this.idx + 1) % this.layers.length), 600);
  },
};

// ---------- Choix du lieu et favoris ----------

const favorites = () => store.get('favorites') || [];
function saveFavorites(list) {
  store.set('favorites', list.length ? list : null);
  renderQuick();
  renderFavorites();
  if (current) renderFavButton(current);
}

// Lieu affiché qu'on peut mettre en favori : ville cherchée ou favorite, ou commune du mode « ma position »
// quand sa prévision est calculée sur place. Pas les lieux suivis (Le Lavandou, Cambrils), toujours proposés.
function favoritable(fc) {
  const sel = store.get('place') ?? { gps: true };
  if (sel.latitude != null) return favoriteOf(sel);
  if (sel.gps && fc?.local) return favoriteOf({ name: fc.place, latitude: fc.latitude, longitude: fc.longitude, timezone: fc.timezone });
  return null;
}

function renderFavButton(fc) {
  const btn = $('#fav-btn');
  const spot = favoritable(fc);
  btn.hidden = !spot;
  if (!spot) return;
  const on = findFavorite(favorites(), spot) >= 0;
  btn.textContent = on ? '★' : '☆';
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', on ? `Retirer ${spot.name} des favoris` : `Ajouter ${spot.name} aux favoris`);
}

function choose(place) {
  store.set('place', place);
  $('#place-dialog').close();
  renderQuick();
  load();
}

// Raccourcis sous la barre du haut : ma position, lieux suivis, puis villes favorites, d'un appui.
async function renderQuick() {
  const nav = $('#quick');
  const sel = store.get('place') ?? { gps: true };
  const tracked = await trackedPlaces();
  const favs = favorites();
  const chips = [
    { label: '📍 Ma position', place: { gps: true }, on: !!sel.gps },
    ...tracked.map((p) => {
      const place = p.path === 'data/' ? { home: true } : { tracked: p.path };
      return { label: p.place, place, on: p.path === 'data/' ? !!sel.home : sel.tracked === p.path };
    }),
    ...favs.map((f) => ({ label: `★ ${f.name}`, place: f, on: sel.latitude != null && samePlace(sel, f) })),
  ];
  // Sans favori ni lieu suivi, une seule puce ne sert à rien.
  nav.hidden = chips.length < 2;
  nav.innerHTML = chips.map((c, i) => `<button type="button" class="chip${c.on ? ' on' : ''}" data-i="${i}"${c.on ? ' aria-current="true"' : ''}>${esc(c.label)}</button>`).join('');
  nav.querySelectorAll('button').forEach((b) => (b.onclick = () => choose(chips[+b.dataset.i].place)));
  nav.querySelector('.on')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

// Favoris dans la fenêtre de choix du lieu : afficher, monter d'un cran, retirer.
function renderFavorites() {
  const ul = $('#favorites');
  const favs = favorites();
  ul.hidden = !favs.length;
  ul.innerHTML = favs.map((f, i) => `<li class="row">
      <button type="button" class="pick" data-i="${i}">★ ${esc(f.name)}<small>${esc(f.admin || 'favori')}</small></button>
      ${i > 0 ? `<button type="button" class="mini" data-up="${i}" aria-label="Monter ${esc(f.name)}">↑</button>` : ''}
      <button type="button" class="mini" data-del="${i}" aria-label="Retirer ${esc(f.name)} des favoris">✕</button>
    </li>`).join('');
  ul.querySelectorAll('.pick').forEach((b) => (b.onclick = () => choose(favs[+b.dataset.i])));
  ul.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => saveFavorites(moveFavorite(favs, +b.dataset.up, -1))));
  ul.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => saveFavorites(removeFavorite(favs, favs[+b.dataset.del]))));
}

function setupSearch() {
  const dlg = $('#place-dialog');
  const input = $('#search-input');
  const list = $('#search-results');
  let timer;
  let results = [];
  $('#place-btn').onclick = () => { renderFavorites(); dlg.showModal(); input.focus(); };
  $('#home-btn').onclick = () => choose({ home: true });
  $('#gps-btn').onclick = () => choose({ gps: true });
  $('#fav-btn').onclick = () => {
    const spot = favoritable(current);
    if (spot) saveFavorites(toggleFavorite(favorites(), spot));
  };
  trackedPlaces().then((places) => {
    $('#tracked').innerHTML = places.map((p, i) => `<li><button type="button" data-i="${i}">⭐ ${esc(p.place)}<small>prévision complète</small></button></li>`).join('');
    $('#tracked').querySelectorAll('button').forEach((b) => (b.onclick = () => {
      const p = places[+b.dataset.i];
      choose(p.path === 'data/' ? { home: true } : { tracked: p.path });
    }));
  });
  // Résultats de recherche : un appui sur la ville l'affiche, l'étoile l'ajoute aux favoris (ou l'en retire).
  const showResults = () => {
    const favs = favorites();
    list.innerHTML = results.map((r, i) => {
      const on = findFavorite(favs, r) >= 0;
      return `<li class="row">
        <button type="button" class="pick" data-i="${i}">${esc(r.name)}<small>${esc(r.admin)}</small></button>
        <button type="button" class="mini star${on ? ' on' : ''}" data-fav="${i}" aria-pressed="${on}" aria-label="${on ? 'Retirer des' : 'Ajouter aux'} favoris">${on ? '★' : '☆'}</button>
      </li>`;
    }).join('') || '<li><small>Aucun résultat</small></li>';
    list.querySelectorAll('.pick').forEach((b) => (b.onclick = () => choose(results[+b.dataset.i])));
    list.querySelectorAll('[data-fav]').forEach((b) => (b.onclick = () => {
      saveFavorites(toggleFavorite(favorites(), results[+b.dataset.fav]));
      showResults();
    }));
  };
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (input.value.trim().length < 2) { results = []; list.innerHTML = ''; return; }
      results = await geocode(input.value.trim()).catch(() => []);
      showResults();
    }, 250);
  };
  renderFavorites();
  renderQuick();
}

$('#refresh').onclick = load;
$('#tab-rain').onclick = () => radar.tab('rain');
$('#tab-wind').onclick = () => radar.tab('wind');
$('#tab-waves').onclick = () => radar.tab('waves');
setupSearch();
radar.init();
load();
setInterval(() => { if (document.visibilityState === 'visible') load(); }, 15 * 60000);

// Dans l'appli Android, le téléphone garde lui-même les données hors ligne : pas de service worker,
// et un bouton ouvre les réglages du widget.
if (window.MeteoApp) {
  const b = document.createElement('button');
  b.className = 'icon-btn'; b.id = 'settings'; b.setAttribute('aria-label', 'Réglages du widget et des alertes');
  b.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></g></svg>';
  b.onclick = () => window.MeteoApp.openSettings();
  $('#refresh').after(b);
  document.documentElement.classList.add('in-app');
} else if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
