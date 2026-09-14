import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Runtime config from command-line flags (preferred — they work the same in
 * PowerShell, cmd, bash and npm scripts) with environment variables as a
 * fallback.
 *
 *   --backend=mock|bluetooth|sony|gphoto2
 *                                 BULBREMOTE_BACKEND   default mock
 *   --bulb-style=toggle|hold      BULBREMOTE_BULB_STYLE
 *                                                      how a Bluetooth bulb exposure is
 *                                                      opened/closed; default toggle
 *   --port=8787                   PORT                 default 8787
 *   --lan                         BULBREMOTE_LAN=1     listen on the local network
 *                                                      (e.g. to use your phone)
 *   --token=...                   BULBREMOTE_TOKEN     access token; generated and
 *                                                      saved to .bulbremote-token
 *                                                      if not given
 */
export const BACKENDS = ['mock', 'bluetooth', 'sony', 'gphoto2'];
export const BULB_STYLES = ['toggle', 'hold'];

export function loadConfig(rootDir, argv = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      backend: { type: 'string' },
      'bulb-style': { type: 'string' },
      port: { type: 'string' },
      lan: { type: 'boolean' },
      token: { type: 'string' },
    },
    strict: true,
  });

  const backend = (values.backend ?? env.BULBREMOTE_BACKEND ?? 'mock').toLowerCase();
  if (!BACKENDS.includes(backend)) {
    throw new Error(`Unknown backend "${backend}". Use one of: ${BACKENDS.join(', ')}.`);
  }

  const bulbStyle = (values['bulb-style'] ?? env.BULBREMOTE_BULB_STYLE ?? 'toggle').toLowerCase();
  if (!BULB_STYLES.includes(bulbStyle)) {
    throw new Error(`Unknown bulb style "${bulbStyle}". Use one of: ${BULB_STYLES.join(', ')}.`);
  }

  const port = Number(values.port ?? env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${values.port ?? env.PORT}".`);
  }

  const lan = values.lan ?? ['1', 'true', 'yes'].includes(String(env.BULBREMOTE_LAN).toLowerCase());
  const token = values.token ?? env.BULBREMOTE_TOKEN ?? loadOrCreateToken(rootDir);

  return { backend, bulbStyle, port, lan, host: lan ? '0.0.0.0' : '127.0.0.1', token };
}

// Saved so a phone bookmark with ?token=... keeps working across restarts.
// Delete the file to rotate the token.
function loadOrCreateToken(rootDir) {
  const file = path.join(rootDir, '.bulbremote-token');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{32,}$/.test(saved)) return saved;
  } catch {
    // no saved token yet
  }
  const token = randomBytes(16).toString('hex');
  try {
    fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  } catch {
    // read-only folder: fine, the token just changes each start
  }
  return token;
}
