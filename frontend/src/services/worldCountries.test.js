import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { ISO_NUM_TO_A2, countryName, featureCountryCode } from './worldCountries.js';

const topology = JSON.parse(fs.readFileSync(new URL('../../node_modules/world-atlas/countries-110m.json', import.meta.url), 'utf8'));
const shapes = topology.objects.countries.geometries;
const normalise = value => value.toLowerCase().replace(/[^a-z]/g, '');

// Shape names in the map data that legitimately differ from Intl's English names.
const ACCEPTED_NAME_DIFFERENCES = {
  'W. Sahara': 'EH', 'United States of America': 'US', 'Dem. Rep. Congo': 'CD', 'Dominican Rep.': 'DO', 'Falkland Is.': 'FK',
  'Fr. S. Antarctic Lands': 'TF', 'Central African Rep.': 'CF', Congo: 'CG', 'Eq. Guinea': 'GQ', Palestine: 'PS', Myanmar: 'MM',
  Turkey: 'TR', 'Solomon Is.': 'SB', 'Bosnia and Herz.': 'BA', Macedonia: 'MK', 'Trinidad and Tobago': 'TT', 'S. Sudan': 'SS',
  'N. Cyprus': 'CY', Somaliland: 'SO', Kosovo: 'XK',
};

test('every country shape in the bundled world map resolves to an alpha-2 code', () => {
  const unmapped = shapes.filter(shape => !featureCountryCode(shape)).map(shape => `${shape.id} ${shape.properties.name}`);
  assert.deepEqual(unmapped, [], 'unmapped shapes stay grey and cannot be clicked');
});

test('mapped codes agree with the map shape names, so no country is coloured as another', () => {
  const regions = new Intl.DisplayNames(['en'], { type: 'region' });
  for (const shape of shapes) {
    const code = featureCountryCode(shape);
    const name = shape.properties.name;
    if (ACCEPTED_NAME_DIFFERENCES[name]) assert.equal(code, ACCEPTED_NAME_DIFFERENCES[name], name);
    else assert.equal(normalise(regions.of(code)), normalise(name), `${name} is mapped to ${code}`);
  }
});

test('country table has valid, unique alpha-2 codes', () => {
  const codes = Object.values(ISO_NUM_TO_A2);
  assert.ok(codes.every(code => /^[A-Z]{2}$/.test(code)));
  assert.equal(new Set(codes).size, codes.length, 'duplicate alpha-2 code');
});

test('feature lookup accepts string and zero-padded numeric ids and rejects unknown shapes', () => {
  assert.equal(featureCountryCode({ id: '356' }), 'IN');
  assert.equal(featureCountryCode({ id: '084' }), 'BZ');
  assert.equal(featureCountryCode({ id: 834 }), 'TZ');
  assert.equal(featureCountryCode({ properties: { name: 'Kosovo' } }), 'XK');
  assert.equal(featureCountryCode({ id: '999999', properties: { name: 'Atlantis' } }), null);
  assert.equal(featureCountryCode(null), null);
});

test('country names are readable and non-codes pass through safely', () => {
  assert.equal(countryName('IN'), 'India');
  assert.equal(countryName('US'), 'United States');
  assert.equal(countryName('Unknown'), 'Unknown');
  assert.equal(countryName(null), 'Unknown');
  assert.equal(countryName('in'), 'in');
});
