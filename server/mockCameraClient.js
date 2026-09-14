const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * In-memory stand-in for SonyCameraClient / Gphoto2Client. Lets the frontend
 * and engine be built and demoed without touching real hardware. Swap this
 * for SonyCameraClient (Wi-Fi) or Gphoto2Client (USB) in server/index.js.
 */
export class MockCameraClient {
  constructor({ latencyMs = 150 } = {}) {
    this.latencyMs = latencyMs;
    this.displayName = 'Mock camera';
    this.connected = false;
  }

  async connect() {
    await wait(this.latencyMs);
    this.connected = true;
  }

  async disconnect() {
    this.connected = false;
  }

  async openBulb() {
    if (!this.connected) throw new Error('Not connected');
    await wait(this.latencyMs);
  }

  async closeBulb() {
    if (!this.connected) throw new Error('Not connected');
    await wait(this.latencyMs);
  }

  async triggerShutter() {
    if (!this.connected) throw new Error('Not connected');
    await wait(this.latencyMs);
  }

  isReachable() {
    return this.connected;
  }
}
