// Star-trail exposure limits: the 500 rule and Frédéric Michaud's NPF rule.
// Pure functions shared by the browser UI and the tests.
//
//   500 rule            t = 500 / (focal × crop factor)
//   NPF, simplified     t = (35·N + 30·p) / f
//   NPF, complete       t = K · (16.856·N + 0.0997·f + 13.713·p) / (f · cos δ)
//
// N = aperture (f-number), p = pixel pitch in µm, f = real focal length in
// mm (not 35 mm-equivalent — pixel pitch already accounts for the sensor),
// δ = declination of the stars you're pointing at, K = trailing tolerance
// (1 = pinpoint stars, ~2 = slight trails you'd only see at 100 %).

/**
 * Sensor specs by camera model (the name Sony cameras report over Bluetooth).
 * Pixel pitch = sensor width / horizontal pixels.
 */
export const SENSORS = [
  { model: 'ILCE-7CR', name: 'Sony a7CR', widthMm: 35.7, widthPx: 9504, crop: 1 },
  { model: 'ILCE-7RM5', name: 'Sony a7R V', widthMm: 35.7, widthPx: 9504, crop: 1 },
  { model: 'ILCE-7RM4A', name: 'Sony a7R IVA', widthMm: 35.7, widthPx: 9504, crop: 1 },
  { model: 'ILCE-7RM4', name: 'Sony a7R IV', widthMm: 35.7, widthPx: 9504, crop: 1 },
  { model: 'ILCE-7RM3', name: 'Sony a7R III', widthMm: 35.9, widthPx: 7952, crop: 1 },
  { model: 'ILCE-1', name: 'Sony a1', widthMm: 35.9, widthPx: 8640, crop: 1 },
  { model: 'ILCE-7CM2', name: 'Sony a7C II', widthMm: 35.9, widthPx: 7008, crop: 1 },
  { model: 'ILCE-7M4', name: 'Sony a7 IV', widthMm: 35.9, widthPx: 7008, crop: 1 },
  { model: 'ILCE-7C', name: 'Sony a7C', widthMm: 35.6, widthPx: 6000, crop: 1 },
  { model: 'ILCE-7M3', name: 'Sony a7 III', widthMm: 35.6, widthPx: 6000, crop: 1 },
  { model: 'ILCE-9', name: 'Sony a9', widthMm: 35.6, widthPx: 6000, crop: 1 },
  { model: 'ILCE-7SM3', name: 'Sony a7S III', widthMm: 35.6, widthPx: 4240, crop: 1 },
  { model: 'ILCE-6700', name: 'Sony a6700', widthMm: 23.3, widthPx: 6192, crop: 1.5 },
  { model: 'ILCE-6600', name: 'Sony a6600', widthMm: 23.5, widthPx: 6000, crop: 1.5 },
  { model: 'ILCE-6400', name: 'Sony a6400', widthMm: 23.5, widthPx: 6000, crop: 1.5 },
  { model: 'ILCE-6100', name: 'Sony a6100', widthMm: 23.5, widthPx: 6000, crop: 1.5 },
  { model: 'ZV-E10', name: 'Sony ZV-E10', widthMm: 23.5, widthPx: 6000, crop: 1.5 },
];

export function pixelPitchMicrons(sensor) {
  return (sensor.widthMm / sensor.widthPx) * 1000;
}

/**
 * Sensor for a camera model name like "ILCE-7CR". Exact match only, so an
 * a7C never picks up the a7CR's 61 MP sensor. Returns null if unknown.
 */
export function sensorForModel(modelName) {
  const wanted = String(modelName || '').trim().toUpperCase();
  return SENSORS.find((s) => s.model === wanted) || null;
}

export function rule500Seconds({ focalMm, crop = 1 }) {
  if (!(focalMm > 0) || !(crop > 0)) return null;
  return 500 / (focalMm * crop);
}

export function npfSimpleSeconds({ aperture, pixelPitch, focalMm }) {
  if (!(aperture > 0) || !(pixelPitch > 0) || !(focalMm > 0)) return null;
  return (35 * aperture + 30 * pixelPitch) / focalMm;
}

export function npfCompleteSeconds({ aperture, pixelPitch, focalMm, declinationDeg = 0, k = 1 }) {
  if (!(aperture > 0) || !(pixelPitch > 0) || !(focalMm > 0) || !(k > 0)) return null;
  const cos = Math.cos((Math.abs(declinationDeg) * Math.PI) / 180);
  if (cos < 0.05) return null; // near the celestial pole the limit stops meaning anything
  return (k * (16.856 * aperture + 0.0997 * focalMm + 13.713 * pixelPitch)) / (focalMm * cos);
}

export const RULES = {
  'npf-complete': 'NPF (complete)',
  'npf-simple': 'NPF (simplified)',
  rule500: '500 rule',
};

/**
 * All limits for the given equipment, plus the one the chosen rule gives,
 * rounded down to whole seconds (the exposure timer's resolution). Rounding
 * down keeps stars inside the limit.
 *
 * `apsc: true` = an APS-C lens on a full-frame body, which puts the camera in
 * crop mode. That crops the frame but keeps the same pixels, so only the 500
 * rule (which works on the crop factor) changes; NPF uses the real focal
 * length and pixel pitch and gives the same answer.
 */
export function exposureLimits({ focalMm, aperture, sensor, declinationDeg = 0, k = 1, rule = 'npf-complete', apsc = false }) {
  const pixelPitch = sensor ? pixelPitchMicrons(sensor) : null;
  const crop = sensor ? (apsc ? Math.max(sensor.crop, 1.5) : sensor.crop) : 1;
  const limits = {
    pixelPitch,
    'npf-complete': npfCompleteSeconds({ aperture, pixelPitch, focalMm, declinationDeg, k }),
    'npf-simple': npfSimpleSeconds({ aperture, pixelPitch, focalMm }),
    rule500: rule500Seconds({ focalMm, crop }),
  };
  const chosen = limits[rule];
  return { ...limits, crop, rule, seconds: chosen == null ? null : Math.max(1, Math.floor(chosen)) };
}
