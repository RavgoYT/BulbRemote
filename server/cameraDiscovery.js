import dgram from 'node:dgram';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

/**
 * Sends an SSDP M-SEARCH multicast query and collects whatever responds.
 * Generic UPnP discovery — nothing Sony-proprietary about this step. Manual
 * IP entry (exposed in the frontend) remains the reliable fallback if a
 * specific camera/router combo doesn't cooperate with multicast.
 */
export function discoverCameras(durationMs = 4000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const found = new Map(); // host -> raw response, deduped

    socket.on('message', (msg) => {
      const text = msg.toString('utf8');
      const match = text.match(/LOCATION:\s*http:\/\/([^:/\s]+)/i);
      if (match) {
        found.set(match[1], text);
      }
    });

    socket.bind(() => {
      const query = [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 2',
        'ST: urn:schemas-sony-com:service:ScalarWebAPI:1',
        '', '',
      ].join('\r\n');
      const buf = Buffer.from(query);
      socket.send(buf, 0, buf.length, SSDP_PORT, SSDP_ADDR);
    });

    setTimeout(() => {
      socket.close();
      resolve([...found.entries()].map(([host, raw]) => ({ host, raw })));
    }, durationMs);
  });
}
