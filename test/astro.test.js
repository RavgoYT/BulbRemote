import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SENSORS, pixelPitchMicrons, sensorForModel, rule500Seconds, npfSimpleSeconds, npfCompleteSeconds, exposureLimits,
} from '../public/astro.js';

const close = (actual, expected, tolerance, label) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);

test('a7CR pixel pitch is ~3.76 µm (35.7 mm / 9504 px)', () => {
  close(pixelPitchMicrons(sensorForModel('ILCE-7CR')), 3.756, 0.01, 'pitch');
});

test('sensor lookup is exact: an a7C is not an a7CR', () => {
  assert.equal(sensorForModel('ILCE-7CR').name, 'Sony a7CR');
  assert.equal(sensorForModel('ilce-7c').name, 'Sony a7C');
  close(pixelPitchMicrons(sensorForModel('ILCE-7C')), 5.93, 0.01, 'a7C pitch');
  assert.equal(sensorForModel('Sony camera (Bluetooth)'), null);
  assert.equal(sensorForModel(''), null);
});

test('every sensor entry is plausible', () => {
  for (const s of SENSORS) {
    const p = pixelPitchMicrons(s);
    assert.ok(p > 3 && p < 9, `${s.model} pitch ${p}`);
    assert.ok([1, 1.5].includes(s.crop), `${s.model} crop`);
  }
});

test('500 rule', () => {
  assert.equal(rule500Seconds({ focalMm: 20, crop: 1 }), 25);
  close(rule500Seconds({ focalMm: 20, crop: 1.5 }), 16.67, 0.01, 'APS-C');
  assert.equal(rule500Seconds({ focalMm: 0 }), null);
});

test('NPF simplified: (35·N + 30·p) / f', () => {
  // 14 mm f/2.8 on a 24 MP full frame (p ≈ 5.93): (98 + 177.9) / 14
  close(npfSimpleSeconds({ aperture: 2.8, pixelPitch: 5.93, focalMm: 14 }), 19.71, 0.01, 'simple');
});

test('NPF complete: K·(16.856·N + 0.0997·f + 13.713·p) / (f·cos δ)', () => {
  const base = { aperture: 2.8, pixelPitch: 5.93, focalMm: 14 };
  // (47.197 + 1.396 + 81.318) / 14
  close(npfCompleteSeconds(base), 9.279, 0.005, 'δ = 0');
  // Pointing toward the pole allows longer: divide by cos 60° = 0.5
  close(npfCompleteSeconds({ ...base, declinationDeg: 60 }), 18.56, 0.01, 'δ = 60°');
  close(npfCompleteSeconds({ ...base, k: 2 }), 18.56, 0.01, 'K = 2');
  assert.equal(npfCompleteSeconds({ ...base, declinationDeg: 89 }), null, 'meaningless at the pole');
  assert.equal(npfCompleteSeconds({ ...base, aperture: 0 }), null);
});

test('exposureLimits: a7CR, 20 mm f/1.8 — the rules disagree a lot, NPF is strictest', () => {
  const limits = exposureLimits({ focalMm: 20, aperture: 1.8, sensor: sensorForModel('ILCE-7CR') });
  close(limits['npf-complete'], 4.19, 0.01, 'NPF complete');
  close(limits['npf-simple'], 8.79, 0.01, 'NPF simple');
  assert.equal(limits.rule500, 25);
  assert.equal(limits.seconds, 4, 'rounded down to whole seconds');

  assert.equal(exposureLimits({ focalMm: 20, aperture: 1.8, sensor: sensorForModel('ILCE-7CR'), rule: 'rule500' }).seconds, 25);
});

test('matches independent sources: Michaud, Loef calculator, PhotoPills', () => {
  const a7cr = { aperture: 1.8, pixelPitch: pixelPitchMicrons(sensorForModel('ILCE-7CR')), focalMm: 20 };
  // Loef's open-source calculator shows 8.8 s (simplified) and 4.2 s (complete, k = 1).
  close(npfSimpleSeconds(a7cr), 8.8, 0.05, 'Loef simplified');
  close(npfCompleteSeconds({ ...a7cr, k: 1 }), 4.2, 0.05, 'Loef complete k=1');
  // Michaud: the simplified rule is the complete rule at k = 2, δ = 0 (rounded constants).
  close(npfCompleteSeconds({ ...a7cr, k: 2 }) / npfSimpleSeconds(a7cr), 0.955, 0.01, 'simplified ≈ complete k=2');

  // PhotoPills (published screenshot): Nikon Z 6, 15 mm f/2.8, δ = 0 —
  // "Default" 17.26 s, "Accurate" 8.63 s. Z 6: 35.9 mm / 6048 px.
  const z6 = { aperture: 2.8, pixelPitch: (35.9 / 6048) * 1000, focalMm: 15 };
  close(npfCompleteSeconds({ ...z6, k: 2 }), 17.26, 0.12, 'PhotoPills Default = k 2');
  close(npfCompleteSeconds({ ...z6, k: 1 }), 8.63, 0.06, 'PhotoPills Accurate = k 1');
});

test('APS-C lens on a full-frame body: 500 rule gets 1.5x stricter, NPF unchanged', () => {
  const base = { focalMm: 16, aperture: 1.4, sensor: sensorForModel('ILCE-7CR'), k: 2 };
  const full = exposureLimits(base);
  const apsc = exposureLimits({ ...base, apsc: true });
  assert.equal(full.crop, 1);
  assert.equal(apsc.crop, 1.5);
  close(full.rule500, 31.25, 0.01, 'full-frame 500 rule');
  close(apsc.rule500, 20.83, 0.01, 'crop-mode 500 rule');
  assert.equal(apsc['npf-complete'], full['npf-complete'], 'same pixels, same NPF');
  assert.equal(apsc['npf-simple'], full['npf-simple']);

  // An APS-C body is already 1.5 — the switch never compounds it.
  const a6700 = { focalMm: 16, aperture: 1.4, sensor: sensorForModel('ILCE-6700') };
  assert.equal(exposureLimits({ ...a6700, apsc: true }).crop, 1.5);
});

test('exposureLimits never recommends less than 1 s, and is null without equipment', () => {
  assert.equal(exposureLimits({ focalMm: 600, aperture: 1, sensor: sensorForModel('ILCE-7CR') }).seconds, 1);
  assert.equal(exposureLimits({ focalMm: 20, aperture: 1.8, sensor: null }).seconds, null);
});
