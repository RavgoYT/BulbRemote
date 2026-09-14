import dgram from 'node:dgram';
import os from 'node:os';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const SEARCH_TARGET = 'urn:schemas-sony-com:service:ScalarWebAPI:1';

/**
 * Sends an SSDP M-SEARCH multicast query and collects whatever responds.
 * Generic UPnP discovery — nothing Sony-proprietary about this step. Manual
 * IP entry (exposed in the frontend) remains the reliable fallback if a
 * specific camera/router combo doesn't cooperate with multicast.
 *
 * The query goes out on every IPv4 network interface, not just the default
 * one. That matters on Windows, where WSL, Hyper-V, VPN and VirtualBox
 * adapters often win the default route and a single socket would send the
 * search to a virtual network instead of the camera's Wi-Fi.
 *
 * Never rejects: socket errors on one interface are skipped, and the result
 * is whatever answered in time.
 */
export function discoverCameras({ durationMs = 4000, searchTarget = SEARCH_TARGET } = {}) {
  return new Promise((resolve) => {
    const found = new Map(); // host -> { host, interfaceAddress, raw }
    const sockets = [];
    const query = Buffer.from([
      'M-SEARCH * HTTP/1.1',
      `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
      'MAN: "ssdp:discover"',
      'MX: 2',
      `ST: ${searchTarget}`,
      '', '',
    ].join('\r\n'));

    const addresses = localIPv4Addresses();
    for (const address of addresses.length ? addresses : [undefined]) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(socket);

      socket.on('error', () => closeQuietly(socket));
      socket.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8');
        const match = text.match(/LOCATION:\s*https?:\/\/([^:/\s]+)/i);
        const host = match ? match[1] : rinfo.address;
        if (!found.has(host)) found.set(host, { host, interfaceAddress: address ?? null, raw: text });
      });
      socket.bind({ address, port: 0 }, () => {
        try {
          if (address) socket.setMulticastInterface(address);
          socket.send(query, SSDP_PORT, SSDP_ADDR, () => {});
        } catch {
          closeQuietly(socket);
        }
      });
    }

    setTimeout(() => {
      sockets.forEach(closeQuietly);
      resolve([...found.values()]);
    }, durationMs);
  });
}

function localIPv4Addresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

function closeQuietly(socket) {
  try {
    socket.close();
  } catch {
    // already closed
  }
}
