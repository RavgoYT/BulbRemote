import { timingSafeEqual } from 'node:crypto';

/**
 * Who may control the camera.
 *
 * Every /api call and the WebSocket need the access token. That blocks:
 *   - other devices on your network (in --lan mode they need the link with
 *     ?token=... that the server prints), and
 *   - other websites open in your browser, which can send requests to
 *     localhost but can't read the token out of this app's page.
 *
 * The page gets the token one of two ways:
 *   - opened on this computer via http://localhost — the server writes it
 *     into the HTML (a <meta> tag), so nothing to paste;
 *   - opened anywhere else — from ?token=... in the link, which the page
 *     then remembers.
 *
 * In localhost-only mode the Host header must also be a loopback name, which
 * stops DNS-rebinding tricks from reaching the server under another name.
 */

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function hostnameOf(hostHeader = '') {
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0].toLowerCase();
}

export function isLoopbackRequest(req) {
  return LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) && LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host));
}

export function tokensMatch(expected, provided) {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Express middleware: loopback Host check (localhost mode only). */
export function hostGuard({ lan }) {
  return (req, res, next) => {
    if (lan || LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host))) return next();
    res.status(403).json({ error: 'This server only answers on localhost. Start it with --lan to use it from other devices.' });
  };
}

/** Express middleware: token check for /api routes. */
export function requireToken({ token }) {
  return (req, res, next) => {
    if (tokensMatch(token, req.get('x-bulbremote-token'))) return next();
    res.status(401).json({ error: 'Missing or wrong access token. Open the link printed in the server window.', code: 'unauthorized' });
  };
}

/** ws `verifyClient`: same-origin + token (?token=...) for the WebSocket. */
export function verifyWebSocketClient({ token, lan }) {
  return ({ req, origin }) => {
    const url = new URL(req.url, 'http://placeholder');
    if (!tokensMatch(token, url.searchParams.get('token'))) return false;
    if (!lan && !LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host))) return false;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
}
