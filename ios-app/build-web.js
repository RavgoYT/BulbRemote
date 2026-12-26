// Builds www/, the files packed into the iOS app: the same page as the website's
// /app/, plus the bundled native plugins. Run `npm install` in the repo root first.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const www = path.join(here, 'www');

await import('../scripts/build-site.js');
fs.rmSync(www, { recursive: true, force: true });
fs.cpSync(path.join(here, '..', 'dist-site', 'app'), www, { recursive: true });

await build({
  entryPoints: [path.join(here, 'native-entry.js')],
  outfile: path.join(www, 'native', 'native.js'),
  bundle: true,
  format: 'esm',
  target: 'safari16',
  logLevel: 'warning',
});

// iOS zooms the page when a small text field gets focus; an app shouldn't.
const indexFile = path.join(www, 'index.html');
const html = fs.readFileSync(indexFile, 'utf8');
const fixed = html.replace('initial-scale=1.0,', 'initial-scale=1.0, maximum-scale=1.0,');
if (fixed === html) throw new Error('build-web: viewport tag not found in public/index.html');
fs.writeFileSync(indexFile, fixed);
console.log('built ios-app/www/');
