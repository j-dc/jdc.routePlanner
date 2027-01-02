import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { validVersion } from '/app/version-name.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');
const records = [2, 3].map((number, index) => ({
  csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Test' },
  decision: 'accepted', selectedCandidateId: null, latitude: 50.9 + index * 0.01, longitude: 3.3 + index * 0.01,
  candidates: [], geocodingStatus: 'matched', geocodingReason: '', notes: ''
}));
const version = 'School feest';
const versionPath = encodeURIComponent(version);
const snapshot = { version, routes: [{ driver: 1 }, { driver: 2 }], locations: [], deliveries: [] };
let snapshotReads = 0;
let changeSnapshot = false;
let failSnapshot = false;
let delayGeometry = false;
let geometryReady = false;
let geometryStarts = 0;
const responses = {
  '/api/product-sets': [{ id: 'set-1', name: 'Test', products: [] }],
  '/api/versions': [version],
  [`/api/versions/${versionPath}/product-set`]: { id: 'set-1', name: 'Test', products: [] },
  [`/api/versions/${versionPath}/address-check`]: { state: 'completed' },
  [`/api/versions/${versionPath}/review`]: { totalRecords: 2, pendingCount: 0, acceptedCount: 2, unresolvedCount: 0, readyForNextStep: true, records },
  [`/api/versions/${versionPath}/settings`]: { startLocation: { label: 'Testdepot', latitude: 50.9, longitude: 3.3 }, settings: { nmbDrivers: '2' } },
  [`/api/versions/${versionPath}/matrix-calculation`]: { state: 'completed' },
  [`/api/versions/${versionPath}/route-calculation`]: { state: 'completed' },
  [`/api/versions/${versionPath}/driver-pdfs`]: { state: 'idle' },
  [`/api/versions/${versionPath}/route-maps`]: { state: 'idle' },
  [`/api/versions/${versionPath}/osm-geometry/status`]: { state: 'completed' },
  [`/api/versions/${versionPath}/osm-geometry`]: { type: 'FeatureCollection', features: [] },
  [`/api/versions/${versionPath}/routes`]: { metadata: { actualDifferenceSeconds: 0 }, totalDistanceMeters: 1000, routes: [] },
  [`/api/versions/${versionPath}/route-geometry`]: { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { driver: 1, records: [2] }, geometry: { type: 'MultiLineString', coordinates: [[[3.3, 50.9], [3.31, 50.91]]] } },
    { type: 'Feature', properties: { driver: 2, records: [3] }, geometry: { type: 'MultiLineString', coordinates: [[[3.3, 50.9], [3.32, 50.92]]] } }
  ] }
};
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (request.headers.host === 'routeplanner-api:8080') {
    response.setHeader('access-control-allow-origin', 'http://routeplanner-ui:8080');
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type' });
      return response.end();
    }
    response.setHeader('content-type', 'application/json');
    if (path === `/api/versions/${versionPath}/driver-pdf-data`) {
      if (failSnapshot) {
        response.writeHead(503);
        return response.end('private-test-data');
      }
      snapshotReads++;
      return response.end(JSON.stringify(changeSnapshot && snapshotReads > 1 ? { ...snapshot, changed: true } : snapshot));
    }
    if (delayGeometry && path === `/api/versions/${versionPath}/osm-geometry/status`)
      return response.end(JSON.stringify({ state: geometryStarts ? (geometryReady ? 'completed' : 'running') : 'idle' }));
    if (delayGeometry && path === `/api/versions/${versionPath}/osm-geometry`) {
      if (request.method === 'POST') {
        geometryStarts++;
        setTimeout(() => { geometryReady = true; }, 2500);
        response.writeHead(202);
        return response.end('{"state":"running"}');
      }
      if (!geometryReady) {
        response.writeHead(404);
        return response.end('{}');
      }
    }
    if (!(path in responses)) response.writeHead(404);
    return response.end(JSON.stringify(responses[path] ?? {}));
  }
  if (path === '/test-tile.png') {
    response.writeHead(200, { 'content-type': 'image/png' });
    return response.end(tile);
  }
  try {
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (file.includes('..')) throw new Error('Invalid path');
    let data = await readFile(join('/frontend', file));
    if (file === 'index.html') {
      const stub = `<script>const d=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');Object.defineProperty(HTMLImageElement.prototype,'src',{get:d.get,set(value){d.set.call(this,value.startsWith('https://tile.openstreetmap.org/')?'/test-tile.png':value)}});</script>`;
      data = Buffer.from(data.toString().replace('<head>', `<head>${stub}`));
    }
    response.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });
    response.end(data);
  } catch {
    response.writeHead(404);
    response.end();
  }
});

test('worker version names reject unsafe paths and reserved names', () => {
  for (const value of ['legacy', 'School feest 2027', '20261117T1234561234567Z', 'A'])
    assert.equal(validVersion(value), true, value);
  for (const value of ['../x', 'test/name', 'test\\name', 'CON', 'new', 'Legacy',
    'test.', ' test', 'test ', 'a\n', 'a'.repeat(65), 'é'])
    assert.equal(validVersion(value), false, value);
});

async function runWorker() {
  const child = spawn(process.execPath, ['/app/entrypoint.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { code, output };
}

test('browser job publishes one map per driver and preserves previous output if the plan changes', async () => {
  await mkdir(`/output/${version}`, { recursive: true });
  await writeFile('/jobs/route-map-version', version);
  await new Promise(resolve => server.listen(8080, '0.0.0.0', resolve));
  try {
    const first = await runWorker();
    assert.equal(first.code, 0, first.output);
    assert.deepEqual((await readdir(`/output/${version}/route-maps`)).sort(), ['chauffeur-1.png', 'chauffeur-2.png', 'manifest.json']);
    const original = await readFile(`/output/${version}/route-maps/chauffeur-1.png`);
    const manifest = JSON.parse(await readFile(`/output/${version}/route-maps/manifest.json`, 'utf8'));
    const hash = data => createHash('sha256').update(data).digest('hex');
    assert.equal(manifest.snapshotSha256, hash(JSON.stringify(snapshot)));
    assert.equal(manifest.maps['1'], hash(original));
    assert.equal(manifest.maps['2'], hash(await readFile(`/output/${version}/route-maps/chauffeur-2.png`)));
    assert.equal(original.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.notDeepEqual(original, await readFile(`/output/${version}/route-maps/chauffeur-2.png`));
    failSnapshot = true;
    const unavailable = await runWorker();
    assert.equal(unavailable.code, 1, unavailable.output);
    assert.match(unavailable.output, /route-API antwoordde met HTTP 503/);
    assert.doesNotMatch(unavailable.output, /private-test-data/);
    assert.deepEqual(await readFile(`/output/${version}/route-maps/chauffeur-1.png`), original);
    failSnapshot = false;
    snapshotReads = 0;
    changeSnapshot = true;
    const stale = await runWorker();
    assert.equal(stale.code, 1, stale.output);
    assert.deepEqual(await readFile(`/output/${version}/route-maps/chauffeur-1.png`), original);
    assert.deepEqual(await readdir(`/output/${version}`), ['route-maps']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('browser job reports a network error without exposing route data', async () => {
  await mkdir(`/output/${version}`, { recursive: true });
  await writeFile('/jobs/route-map-version', version);
  const result = await runWorker();
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /routegegevens ophalen \(TypeError, oorzaak: ECONNREFUSED\)/);
});

test('browser job waits for newly started local geometry before rendering', async () => {
  await mkdir(`/output/${version}`, { recursive: true });
  await writeFile('/jobs/route-map-version', version);
  delayGeometry = true;
  geometryReady = false;
  geometryStarts = 0;
  changeSnapshot = false;
  snapshotReads = 0;
  await new Promise(resolve => server.listen(8080, '0.0.0.0', resolve));
  try {
    const result = await runWorker();
    assert.equal(result.code, 0, result.output);
    assert.equal(geometryStarts, 1);
    assert.equal(geometryReady, true);
    assert.deepEqual((await readdir(`/output/${version}/route-maps`)).sort(), ['chauffeur-1.png', 'chauffeur-2.png', 'manifest.json']);
  } finally {
    delayGeometry = false;
    await new Promise(resolve => server.close(resolve));
  }
});
