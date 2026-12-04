import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreHour, shoreAngle, bestWindows, buildActivities } from '../web/js/activities.js';
import { buildAlerts, dayWord } from '../web/js/alerts.js';
import { parseMeteoAlarm } from '../scripts/vigilance.mjs';

const H = (o) => ({ time: '2026-10-26T14:00', temp: 22, wind: 18, gust: 22, dir: 150, pop: 0, cloud: 10, code: 0, isDay: true, ...o });

test('orientation de la plage : vent de mer / vent de terre', () => {
  assert.equal(shoreAngle(150, 150), 0);
  assert.equal(shoreAngle(330, 150), 180);
  assert.equal(shoreAngle(240, 150), 90);
});

test('sortie bateau : mer calme et vent modéré, pas par coup de vent ni mer formée', () => {
  const calm = scoreHour('bateau', H({ wind: 6, gust: 9 }), { wave: 0.3 }, 150).score;
  const windy = scoreHour('bateau', H({ wind: 18, gust: 26 }), { wave: 0.6 }, 150).score;
  const rough = scoreHour('bateau', H({ wind: 6, gust: 9 }), { wave: 1.1 }, 150);
  assert.ok(calm >= 85, `bon créneau ${calm}`);
  assert.ok(windy < 20, `vent fort ${windy}`);
  assert.ok(rough.score < 30 && rough.notes.includes('mer agitée'));
});

test('baignade : eau chaude, peu de vent, soleil', () => {
  const summer = scoreHour('baignade', H({ temp: 28, wind: 5, gust: 8 }), { sst: 24, wave: 0.2 }, 150).score;
  const autumn = scoreHour('baignade', H({ temp: 18, wind: 5, gust: 8 }), { sst: 17, wave: 0.2 }, 150).score;
  assert.ok(summer > 80 && autumn < 15);
});

test('la nuit et les orages font chuter les scores', () => {
  assert.ok(scoreHour('bateau', H({ wind: 6, gust: 9, isDay: false }), null, 150).score < 25);
  assert.ok(scoreHour('bateau', H({ wind: 6, gust: 9, code: 95, pop: 60 }), null, 150).score < 10);
});

test('meilleurs créneaux : heures de jour consécutives', () => {
  const hours = Array.from({ length: 10 }, (_, i) => H({ time: `2026-10-26T${String(8 + i).padStart(2, '0')}:00` }));
  const scores = [10, 70, 80, 90, 20, 65, 70, 10, 10, 10];
  const w = bestWindows(hours, scores);
  assert.equal(w.length, 2);
  assert.deepEqual([w[0].start, w[0].end, w[0].hours], ['2026-10-26T09:00', '2026-10-26T11:00', 3]);
});

test('alertes : pluie dans l\'heure, coup de vent, vigilance, sans créneau de sortie', () => {
  const hours = Array.from({ length: 24 }, (_, i) => H({ time: new Date(Date.parse('2026-10-26T10:00:00Z') + i * 3600000).toISOString().slice(0, 16), gust: i === 3 ? 38 : i < 5 ? 20 : 8, wind: i < 5 ? 18 : 5 }));
  const fc = { now: '2026-10-26T10:05', hours, rain: { text: 'Pluie vers 10h30', slots: [{ time: '2026-10-26T10:00', precip: 0 }, { time: '2026-10-26T10:15', precip: 0 }, { time: '2026-10-26T10:30', precip: 0.5 }] } };
  fc.activities = buildActivities(hours, [], 150, true);
  const alerts = buildAlerts(fc, { gustKn: 30, vigilance: [{ type: 'Vent', level: 3, color: 'orange', onset: '2026-10-26T08:00:00+00:00', headline: 'Vent violent' }] });
  const types = alerts.map((a) => a.type);
  assert.deepEqual(types.slice(0, 3), ['vigilance', 'pluie', 'vent']);
  assert.ok(!types.includes('session')); // pas de bandeau pour la sortie bateau
  assert.equal(alerts.find((a) => a.type === 'pluie').title, 'Pluie vers 10h30');
  assert.ok(alerts.find((a) => a.type === 'vent').title.includes('70 km/h'));
  assert.equal(dayWord('2026-10-27T09:00', '2026-10-26T10:05'), 'demain');
});

test('MeteoAlarm : vigilance du Var, niveau et type', () => {
  const json = { warnings: [
    { alert: { info: [
      { language: 'fr-FR', event: 'Vent violent', headline: 'Vigilance orange vent', onset: '2026-10-26T06:00:00+00:00', expires: '2026-10-27T06:00:00+00:00',
        parameter: [{ valueName: 'awareness_level', value: '3; orange; Severe' }, { valueName: 'awareness_type', value: '1; Wind' }],
        area: [{ areaDesc: 'Var', geocode: [{ valueName: 'EMMA_ID', value: 'FR083' }] }] },
      { language: 'en-GB', event: 'Wind', parameter: [{ valueName: 'awareness_level', value: '3; orange; Severe' }], area: [{ areaDesc: 'Var' }] },
    ] } },
    { alert: { info: [{ language: 'fr-FR', event: 'Orages', expires: '2026-10-27T06:00:00+00:00', parameter: [{ valueName: 'awareness_level', value: '2; yellow; Moderate' }, { valueName: 'awareness_type', value: '3; Thunderstorm' }], area: [{ areaDesc: 'Bouches-du-Rhône', geocode: [{ valueName: 'EMMA_ID', value: 'FR013' }] }] }] } },
    { alert: { info: [{ language: 'fr-FR', expires: '2026-10-25T06:00:00+00:00', parameter: [{ valueName: 'awareness_level', value: '2; yellow' }], area: [{ areaDesc: 'Var' }] }] } },
  ] };
  const v = parseMeteoAlarm(json, { dept: '83', now: new Date('2026-10-26T10:00:00Z') });
  assert.equal(v.length, 1);
  assert.deepEqual([v[0].type, v[0].level, v[0].color], ['Vent', 3, 'orange']);
});

test('soleil et lune au Lavandou', async () => {
  const { skyDay } = await import('../web/js/astro.js');
  const d = skyDay('2026-10-27', 43.1375, 6.3683, 'Europe/Paris');
  assert.equal(d.sunrise, '07:03');
  assert.equal(d.sunset, '17:35');
  assert.ok(d.moonrise && d.moonset);
  assert.ok(d.moonLit > 90); // pleine lune le 26 octobre 2026
});

test('prévision recalée sur l\'heure actuelle : plus de nuit à 8 h', async () => {
  const { freshen } = await import('../web/js/forecast.js');
  const hours = Array.from({ length: 12 }, (_, i) => ({ time: `2026-10-27T${String(3 + i).padStart(2, '0')}:00`, isDay: 3 + i >= 8 }));
  const fc = { timezone: 'Europe/Paris', now: '2026-10-27T03:21', generatedAt: '2026-10-27T02:21:00Z', hours, days: [{ date: '2026-10-27' }], activities: [{ scores: hours.map((_, i) => i), windows: [] }] };
  const f = freshen(fc, new Date('2026-10-27T07:10:00Z'));
  assert.equal(f.hours[0].time, '2026-10-27T08:00');
  assert.equal(f.hours[0].isDay, true);
  assert.equal(f.activities[0].scores[0], 5);
});

test('drapeau estimé : vert par mer calme, jaune ou rouge par vagues et vent de terre', async () => {
  const { beachFlag } = await import('../web/js/activities.js');
  assert.equal(beachFlag(H({ wind: 5, gust: 8 }), { wave: 0.3 }, 150).color, 'vert');
  assert.equal(beachFlag(H({ wind: 5, gust: 8 }), { wave: 1 }, 150).color, 'jaune');
  assert.equal(beachFlag(H({ wind: 18, gust: 26, dir: 330 }), { wave: 0.3 }, 150).color, 'rouge');
  assert.equal(beachFlag(H({ wind: 5, gust: 8, code: 95 }), { wave: 0.3 }, 150).color, 'rouge');
});

test('vigilance espagnole : zone par son nom', async () => {
  const { parseMeteoAlarm } = await import('../scripts/vigilance.mjs');
  const json = { warnings: [{ alert: { info: [
    { language: 'es-ES', event: 'Aviso amarillo por costeros', headline: 'Aviso amarillo', onset: '2026-10-27T06:00:00+00:00', expires: '2026-10-28T06:00:00+00:00',
      parameter: [{ valueName: 'awareness_level', value: '2; yellow; Moderate' }, { valueName: 'awareness_type', value: '7; coastalevent' }],
      area: [{ areaDesc: 'Costa - Litoral norte de Tarragona' }] },
  ] } }] };
  const list = parseMeteoAlarm(json, { dept: '', areaName: ['Litoral norte de Tarragona', 'Costa - Litoral norte de Tarragona'], lang: 'es', timeZone: 'Europe/Madrid', now: new Date('2026-10-27T08:00:00Z') });
  assert.equal(list.length, 1);
  assert.equal(list[0].type, 'Vagues-submersion');
});

test('Meteocat : mesures regroupées par heure locale', async () => {
  const { hourlyObs } = await import('../scripts/meteocat.mjs');
  const rows = [
    { codi_estacio: 'A', codi_variable: '32', data_lectura: '2026-10-27T06:00:00.000', valor_lectura: '15.2' },
    { codi_estacio: 'A', codi_variable: '30', data_lectura: '2026-10-27T06:00:00.000', valor_lectura: '5' },
    { codi_estacio: 'A', codi_variable: '35', data_lectura: '2026-10-27T05:30:00.000', valor_lectura: '0.4' },
    { codi_estacio: 'A', codi_variable: '35', data_lectura: '2026-10-27T06:00:00.000', valor_lectura: '0.2' },
  ];
  const obs = hourlyObs(rows, [{ id: 'A', km: 3 }], 'Europe/Madrid');
  assert.equal(obs['2026-10-27T07:00'].t, 15.2);
  assert.equal(obs['2026-10-27T07:00'].w, 9.7);
  assert.equal(obs['2026-10-27T07:00'].p, 0.6);
});

// ---------- Détail des jours suivants ----------
import { dayPeriods, threeHourly, dayText } from '../web/js/daydetail.js';

test('détail du jour : moments, tranches de 3 h et résumé', () => {
  const hours = Array.from({ length: 48 }, (_, i) => {
    const d = i < 24 ? '2026-11-13' : '2026-11-14', h = i % 24;
    return { time: `${d}T${String(h).padStart(2, '0')}:00`, temp: 10 + h / 2, feels: 9 + h / 2, precip: h >= 14 && h < 17 ? 1.2 : 0,
      pop: h >= 14 && h < 17 ? 80 : 10, wind: h >= 12 ? 18 : 6, gust: h >= 12 ? 28 : 10, dir: 90, cloud: 50, rh: 70,
      code: h >= 14 && h < 17 ? 63 : 1, isDay: h >= 7 && h < 17, confidence: 70 };
  });
  const marine = hours.map((h) => ({ time: h.time, wave: h.wind > 10 ? 1.4 : 0.3 }));
  const p = dayPeriods(hours, marine, '2026-11-14');
  assert.deepEqual(p.map((x) => x.name), ['Nuit', 'Matin', 'Après-midi', 'Soirée']);
  const pm = p[2];
  assert.equal(pm.precip, 3.6);
  assert.equal(pm.code, 63);
  assert.equal(pm.wave, 1.4);
  const rows = threeHourly(hours, marine, '2026-11-14');
  assert.equal(rows.length, 8);
  assert.equal(rows[4].hour, 12);
  assert.equal(rows[4].precip, 1.2); // 12h à 15h : seule l'heure de 14h est pluvieuse
  assert.equal(rows[5].precip, 2.4);
  assert.equal(rows[4].gust, 28);
  const text = dayText(p);
  assert.equal(text.length, 3); // la nuit n'est pas racontée
  assert.match(text[1], /^Après-midi : pluie, 16 à 19°, 3\.6 mm de pluie \(80 %\), vent assez fort d'E \(raf\. 52 km\/h\), mer 1\.4 m\.$/);
});

test('détail du jour : la neige l\'emporte sur les averses', () => {
  const hours = [80, 80, 73, 73, 80, 73].map((code, i) => ({ time: `2026-11-14T${String(6 + i).padStart(2, '0')}:00`, code, temp: 1, isDay: true }));
  assert.equal(dayPeriods(hours, null, '2026-11-14')[0].code, 73);
});

test('vigilance : même phénomène sur deux périodes = une seule alerte', () => {
  const info = (onset, expires) => ({ language: 'fr-FR', onset, expires, headline: 'Vigilance jaune inondations',
    parameter: [{ valueName: 'awareness_level', value: '2; yellow; Moderate' }, { valueName: 'awareness_type', value: '12; flooding' }],
    area: [{ areaDesc: 'Var', geocode: [{ valueName: 'NUTS3', value: 'FR825' }, { valueName: 'EMMA_ID', value: 'FR083' }] }] });
  const json = { warnings: [
    { alert: { info: [info('2026-11-13T06:00:00+01:00', '2026-11-14T00:00:00+01:00')] } },
    { alert: { info: [info('2026-11-14T00:00:00+01:00', '2026-11-14T16:00:00+01:00')] } },
  ] };
  const v = parseMeteoAlarm(json, { dept: '83', now: new Date('2026-11-13T07:00:00Z') });
  assert.equal(v.length, 1);
  assert.equal(v[0].onset, '2026-11-13T06:00:00+01:00');
  assert.equal(v[0].expires, '2026-11-14T16:00:00+01:00');
  const fc = { now: '2026-11-13T08:00', hours: [], days: [], activities: [] };
  const twice = [v[0], { ...v[0], onset: 'x' }];
  assert.equal(buildAlerts(fc, { vigilance: twice }).filter((a) => a.type === 'vigilance').length, 1);
});

// Conseils de sortie : les heures arrivent comme dans la prévision combinée (pop entre 0 et 1, vent en nœuds, pluie en mm/h).
const day = (date, f) => Array.from({ length: 24 }, (_, i) => H({ time: `${date}T${String(i).padStart(2, '0')}:00`, isDay: i >= 7 && i < 18, temp: 15, ...f(i) }));
const actOf = (acts, id) => acts.find((a) => a.id === id);

test('sorties : 55 mm de pluie et vent fort, ni balade ni vélo ni bateau conseillés', () => {
  // Épisode pluvieux : 55 mm sur la journée, rafales à 60-75 km/h, même entre deux averses.
  const rain = [0, 0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 0.4, 0, 0, 1, 3, 4, 3, 2, 1, 0.6, 0, 0];
  const hours = day('2026-11-24', (i) => ({ precip: rain[i], pop: rain[i] > 0 ? 0.9 : 0.5, wind: 22, gust: 36, cloud: 100, code: rain[i] >= 2 ? 63 : 61 }));
  assert.ok(Math.round(rain.reduce((a, b) => a + b, 0)) >= 50);
  const acts = buildActivities(hours, [], 150, true);
  for (const id of ['balade', 'velo', 'bateau', 'baignade']) {
    const a = actOf(acts, id);
    assert.equal(a.windows.length, 0, `${id} conseillé malgré la pluie`);
    assert.ok(Math.max(...a.scores) < 20, `${id} : score ${Math.max(...a.scores)}`);
  }
  assert.ok(actOf(acts, 'velo').why.includes('pluie'));
});

test('sorties : la probabilité de pluie (0 à 1) et la quantité comptent vraiment', () => {
  const dry = scoreHour('velo', H({ wind: 5, gust: 8, temp: 18 }), null, 150).score;
  const likely = scoreHour('velo', H({ wind: 5, gust: 8, temp: 18, pop: 0.8, precip: 0.3 }), null, 150);
  const pouring = scoreHour('balade', H({ wind: 5, gust: 8, temp: 18, pop: 0.9, precip: 3 }), null, 150);
  assert.ok(dry >= 85, `sec ${dry}`);
  assert.ok(likely.score < 30 && likely.notes.includes('pluie'), `pluie probable ${likely.score}`);
  assert.equal(pouring.score, 0);
  // Même valeur exprimée en % : même résultat.
  assert.equal(scoreHour('velo', H({ wind: 5, gust: 8, temp: 18, pop: 80, precip: 0.3 }), null, 150).score, likely.score);
});

test('sorties : vélo sensible au vent, balade plus tolérante', () => {
  // Vent 30 km/h (16 nœuds), rafales 50 km/h (27 nœuds).
  const velo = scoreHour('velo', H({ wind: 16, gust: 27, temp: 18 }), null, 150);
  const balade = scoreHour('balade', H({ wind: 16, gust: 27, temp: 18 }), null, 150);
  assert.ok(velo.score < 30 && velo.notes.includes('vent fort'), `vélo ${velo.score}`);
  assert.ok(balade.score >= 50, `balade ${balade.score}`);
  // Coup de vent (rafales 80 km/h) : balade déconseillée aussi.
  assert.ok(scoreHour('balade', H({ wind: 25, gust: 43, temp: 18 }), null, 150).score < 10);
});

test('sorties : une averse dans l\'heure qui suit ou juste avant compte', () => {
  const hours = day('2026-11-25', (i) => ({ wind: 5, gust: 8, temp: 18, precip: i === 11 ? 3 : 0, pop: i === 11 ? 0.9 : 0.05 }));
  const acts = buildActivities(hours, [], 150, true);
  const v = actOf(acts, 'velo');
  assert.ok(v.scores[10] < 20, `averse à 11h : 10h vaut ${v.scores[10]}`);
  assert.ok(v.scores[12] < v.scores[15], 'routes mouillées juste après');
  assert.ok(v.scores[15] >= 80, `après-midi sec ${v.scores[15]}`);
  assert.ok(v.windows.some((w) => w.start >= '2026-11-25T13:00'));
});

test('sorties : beau temps calme, tout est conseillé de jour', () => {
  const hours = day('2026-11-26', () => ({ wind: 5, gust: 9, temp: 19, precip: 0, pop: 0.05, cloud: 10 }));
  const acts = buildActivities(hours, [], 150, true);
  for (const id of ['balade', 'velo', 'bateau']) assert.ok(actOf(acts, id).windows.length >= 1, id);
  assert.deepEqual(actOf(acts, 'velo').why, []);
});

test('sorties : loin de la mer, ni bateau ni baignade', () => {
  const hours = day('2026-07-10', () => ({ wind: 4, gust: 7, temp: 28, precip: 0, pop: 0, cloud: 0 }));
  // Ville de l'intérieur : pas de données de mer.
  const inland = buildActivities(hours, null, 180).map((a) => a.id);
  assert.deepEqual(inland, ['balade', 'velo']);
  // Données de mer vides (le modèle de vagues ne couvre pas la terre) : pareil.
  const empty = hours.map((h) => ({ time: h.time, wave: null, sst: null }));
  assert.deepEqual(buildActivities(hours, empty, 180).map((a) => a.id), ['balade', 'velo']);
  // Au bord de la mer : les quatre.
  const sea = hours.map((h) => ({ time: h.time, wave: 0.3, sst: 24 }));
  assert.deepEqual(buildActivities(hours, sea, 150).map((a) => a.id), ['bateau', 'baignade', 'balade', 'velo']);
  // Lieu déclaré au bord de la mer (config) : bateau gardé même si l'API de la mer est en panne.
  assert.ok(buildActivities(hours, null, 150, true).some((a) => a.id === 'bateau'));
});

test('mer : pas d\'état de la mer pour une ville de l\'intérieur', async () => {
  const { fetchMarine } = await import('../web/js/sources.js');
  const times = ['2026-07-10T10:00', '2026-07-10T11:00'];
  const reply = (json) => async () => ({ ok: true, json: async () => json });
  // Bourges : le modèle de vagues renvoie des valeurs vides.
  assert.equal(await fetchMarine(47.08, 2.4, 'Europe/Paris', reply({ latitude: 47.08, longitude: 2.4, hourly: { time: times, wave_height: [null, null], sea_surface_temperature: [null, null] } })), null);
  // Maille marine retenue à plus de 25 km du lieu : pas au bord de la mer non plus.
  assert.equal(await fetchMarine(43.6, 6.4, 'Europe/Paris', reply({ latitude: 43.1, longitude: 6.4, hourly: { time: times, wave_height: [0.4, 0.5] } })), null);
  // Le Lavandou : valeurs présentes, maille toute proche.
  const sea = await fetchMarine(43.1375, 6.3683, 'Europe/Paris', reply({ latitude: 43.125, longitude: 6.375, hourly: { time: times, wave_height: [0.4, 0.5], sea_surface_temperature: [17, 17] } }));
  assert.equal(sea.length, 2);
  assert.equal(sea[0].wave, 0.4);
});
