'use strict';
// The installable app: manifest, icons and the service worker's offline copy.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8'));
const sw = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');

// Width and height straight from a PNG's header.
function pngSize(file) {
  const b = fs.readFileSync(path.join(PUBLIC, file));
  assert.equal(b.toString('ascii', 1, 4), 'PNG', `${file} is a PNG`);
  return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
}

test('the manifest makes an installable, standalone app called ApplesOnly', () => {
  assert.equal(manifest.name, 'ApplesOnly');
  assert.ok(manifest.short_name && manifest.short_name.length <= 12, 'short_name fits under an icon');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  const pngs = manifest.icons.filter((i) => i.type === 'image/png');
  for (const want of [['192x192', 'any'], ['512x512', 'any'], ['192x192', 'maskable'], ['512x512', 'maskable']]) {
    const icon = pngs.find((i) => i.sizes === want[0] && (i.purpose || 'any') === want[1]);
    assert.ok(icon, `a ${want[1]} icon at ${want[0]}`);
    assert.equal(pngSize(icon.src), want[0], `${icon.src} really is ${want[0]}`);
  }
});

test('the service worker caches files that exist, under a versioned name', () => {
  const shell = JSON.parse(/const SHELL = (\[[\s\S]*?\]);/.exec(sw)[1].replace(/'/g, '"').replace(/,\s*\]/, ']'));
  for (const url of shell) {
    if (url === '/') continue;
    assert.ok(fs.existsSync(path.join(PUBLIC, url)), `${url} is in public/`);
  }
  // Everything index.html loads is in the offline copy.
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  for (const [, src] of html.matchAll(/<script src="([^"]+)"/g)) assert.ok(shell.includes(`/${src}`), `${src} is cached`);
  assert.ok(shell.includes('/app.js'), 'app.js (loaded by sync.js) is cached');
  assert.match(sw, /const CACHE = '[a-z]+-v\d+';/);
  assert.match(sw, /caches\.delete/, 'old versions are cleaned up');
});
