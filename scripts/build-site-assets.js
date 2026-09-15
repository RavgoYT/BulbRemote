// Copies everything the website needs into site/ so the folder is
// self-contained (servable by BulbRemote at / or by any static host):
//
//   node scripts/build-site-assets.js
//
//   site/fonts/     DM Sans 300/400/500 + Space Mono 400 (woff2) and their OFL licence
//   site/favicon.svg  the simplified browser-tab icon
//   site/assets/logo-512.png  the main (rose) logo, exported with headless Chrome/Edge
//
// App screenshots (site/assets/app-*.png) come from scripts/capture-app-screenshots.js.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'site');
const fontsDir = path.join(site, 'fonts');
const assetsDir = path.join(site, 'assets');
fs.mkdirSync(fontsDir, { recursive: true });
fs.mkdirSync(assetsDir, { recursive: true });

// ── Fonts ───────────────────────────────────────────────────────────────────
const fontPackage = (name) => path.dirname(fileURLToPath(import.meta.resolve(`@fontsource/${name}/package.json`)));
const fonts = [
  ['dm-sans', ['dm-sans-latin-300-normal.woff2', 'dm-sans-latin-400-normal.woff2', 'dm-sans-latin-500-normal.woff2']],
  ['space-mono', ['space-mono-latin-400-normal.woff2']],
];
for (const [pkg, files] of fonts) {
  const dir = fontPackage(pkg);
  for (const file of files) fs.copyFileSync(path.join(dir, 'files', file), path.join(fontsDir, file));
  const licence = ['LICENSE', 'LICENSE.md', 'OFL.txt'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (licence) fs.copyFileSync(licence, path.join(fontsDir, `${pkg}-LICENSE.txt`));
}
console.log('copied fonts → site/fonts/');

// ── Favicon ─────────────────────────────────────────────────────────────────
fs.copyFileSync(path.join(root, 'public', 'favicon.svg'), path.join(site, 'favicon.svg'));
console.log('copied favicon → site/favicon.svg');

// ── Logo PNG ────────────────────────────────────────────────────────────────
const browser = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => fs.existsSync(p));
if (!browser) throw new Error('Exporting the logo needs Google Chrome or Microsoft Edge.');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bulbremote-site-'));
const png = path.join(assetsDir, 'logo-512.png');
try {
  fs.rmSync(png, { force: true });
  execFileSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    `--user-data-dir=${profile}`,
    '--default-background-color=00000000',
    '--window-size=512,512',
    `--screenshot=${png}`,
    pathToFileURL(path.join(root, 'branding', 'logo-rose.svg')).href,
  ], { stdio: 'ignore', timeout: 60000 });
  if (!fs.existsSync(png)) throw new Error('The browser did not write the logo PNG.');
} finally {
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log('exported logo → site/assets/logo-512.png');
