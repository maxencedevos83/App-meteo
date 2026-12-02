import { test } from 'node:test';
import assert from 'node:assert/strict';
import { favoriteOf, addFavorite, removeFavorite, toggleFavorite, moveFavorite, findFavorite, cleanName } from '../web/js/favorites.js';

const paris = { name: 'Paris', admin: 'Île-de-France, France', latitude: 48.85341, longitude: 2.3488, timezone: 'Europe/Paris' };
const lyon = { name: 'Lyon', admin: 'Auvergne-Rhône-Alpes, France', latitude: 45.74846, longitude: 4.84671, timezone: 'Europe/Paris' };

test('favori : nom sans 📍, coordonnées arrondies, fuseau par défaut', () => {
  assert.deepEqual(favoriteOf({ name: '📍 Bormes-les-Mimosas', latitude: 43.15081, longitude: 6.34172 }),
    { name: 'Bormes-les-Mimosas', latitude: 43.1508, longitude: 6.3417, timezone: 'Europe/Paris' });
  assert.equal(favoriteOf({ name: 'x' }), null);
  assert.equal(cleanName('📍 Hyères'), 'Hyères');
});

test('favoris : ajout sans doublon (même ville à moins d\'1 km), retrait, bascule', () => {
  let list = addFavorite([], paris);
  list = addFavorite(list, lyon);
  list = addFavorite(list, { ...paris, latitude: 48.856, longitude: 2.352 });
  assert.deepEqual(list.map((f) => f.name), ['Paris', 'Lyon']);
  assert.equal(findFavorite(list, { latitude: 45.75, longitude: 4.85 }), 1);
  assert.deepEqual(removeFavorite(list, paris).map((f) => f.name), ['Lyon']);
  assert.deepEqual(toggleFavorite(list, lyon).map((f) => f.name), ['Paris']);
  assert.deepEqual(toggleFavorite(null, lyon).map((f) => f.name), ['Lyon']);
});

test('favoris : déplacement d\'un cran, bornes respectées', () => {
  const list = addFavorite(addFavorite([], paris), lyon);
  assert.deepEqual(moveFavorite(list, 1, -1).map((f) => f.name), ['Lyon', 'Paris']);
  assert.deepEqual(moveFavorite(list, 0, -1).map((f) => f.name), ['Paris', 'Lyon']);
});
