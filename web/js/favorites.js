// Villes favorites : gardées sur le téléphone (localStorage), affichées en raccourcis sous le nom du lieu.
import { distanceKm } from './sources.js';

// Deux lieux à moins d'un kilomètre sont la même ville (le géocodage et le GPS ne donnent pas les mêmes décimales).
const SAME_KM = 1;

/** Nom affichable d'un lieu : sans le 📍 du mode « ma position ». */
export const cleanName = (name) => String(name ?? '').replace(/^📍\s*/u, '').trim();

/** Favori à garder : juste ce qu'il faut pour recalculer sa prévision. */
export function favoriteOf(place) {
  if (!place || !Number.isFinite(+place.latitude) || !Number.isFinite(+place.longitude)) return null;
  return {
    name: cleanName(place.name ?? place.place) || 'Lieu',
    ...(place.admin ? { admin: place.admin } : {}),
    latitude: +(+place.latitude).toFixed(4),
    longitude: +(+place.longitude).toFixed(4),
    timezone: place.timezone || 'Europe/Paris',
  };
}

export const samePlace = (a, b) => !!a && !!b && a.latitude != null && b.latitude != null && distanceKm(a, b) < SAME_KM;

export const findFavorite = (list, place) => (list || []).findIndex((f) => samePlace(f, place));

/** Ajoute le lieu (à la fin), sans doublon. */
export function addFavorite(list, place) {
  const fav = favoriteOf(place);
  if (!fav || findFavorite(list, fav) >= 0) return list || [];
  return [...(list || []), fav];
}

export function removeFavorite(list, place) {
  return (list || []).filter((f) => !samePlace(f, place));
}

/** Ajoute ou retire selon qu'il y est déjà. */
export function toggleFavorite(list, place) {
  return findFavorite(list, place) >= 0 ? removeFavorite(list, place) : addFavorite(list, place);
}

/** Déplace un favori d'un cran (-1 vers le début, +1 vers la fin). */
export function moveFavorite(list, i, step) {
  const j = i + step;
  if (!list || i < 0 || i >= list.length || j < 0 || j >= list.length) return list || [];
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
