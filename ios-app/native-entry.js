// The parts of the iPhone the app page uses, bundled into www/native/native.js
// by build-web.js and loaded by NativeBackend (public/backends.js).

import { SystemBars, SystemBarsStyle } from '@capacitor/core';

export { BleClient } from '@capacitor-community/bluetooth-le';
export { KeepAwake } from '@capacitor-community/keep-awake';

const STATUS_BAR = {
  light: SystemBarsStyle.Light,
  dark: SystemBarsStyle.Dark,
  red: SystemBarsStyle.Dark,
};

/** Keeps the clock and battery readable when the app's theme differs from the iPhone's. */
export function matchStatusBarToTheme() {
  const apply = () => {
    const style = STATUS_BAR[document.documentElement.dataset.theme] ?? SystemBarsStyle.Default;
    SystemBars.setStyle({ style }).catch(() => {});
  };
  new MutationObserver(apply).observe(document.documentElement, { attributeFilter: ['data-theme'] });
  apply();
}
