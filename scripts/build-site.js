// Builds dist-site/: the website and the in-browser app as plain static
// files, ready to upload to any static host (e.g. bulb.ravgo.dev):
//
//   npm run build:site
//
//   dist-site/            the website (site/)
//   dist-site/app/        the app (public/), running over Web Bluetooth
//   dist-site/app/shared/ the engine and Sony Bluetooth code (shared/)
//   dist-site/app/vendor/ the app's fonts
//
// Preview it exactly as a static host serves it: npm run preview:site
//
// Web Bluetooth only works on https:// (or http://localhost), so host it
// with HTTPS.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist-site');

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'site'), dist, { recursive: true });
fs.cpSync(path.join(root, 'public'), path.join(dist, 'app'), { recursive: true });
fs.cpSync(path.join(root, 'shared'), path.join(dist, 'app', 'shared'), { recursive: true });

for (const pkg of ['dm-sans', 'space-mono']) {
  const src = path.dirname(fileURLToPath(import.meta.resolve(`@fontsource/${pkg}/package.json`)));
  const dest = path.join(dist, 'app', 'vendor', pkg);
  fs.mkdirSync(path.join(dest, 'files'), { recursive: true });
  for (const file of fs.readdirSync(src)) {
    if (/^latin-\d+\.css$/.test(file)) fs.copyFileSync(path.join(src, file), path.join(dest, file));
  }
  for (const file of fs.readdirSync(path.join(src, 'files'))) {
    if (/-latin-\d+-normal\.woff2?$/.test(file)) fs.copyFileSync(path.join(src, 'files', file), path.join(dest, 'files', file));
  }
}

const count = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);
console.log(`built dist-site/ (${count(dist)} files) — upload its contents to your host`);
