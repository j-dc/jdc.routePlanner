import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from '/app/node_modules/playwright-core/index.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const serve = async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  try {
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (file.includes('..')) throw new Error('Invalid path');
    const data = await readFile(join('/frontend', file));
    response.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });
    response.end(data);
  } catch {
    response.writeHead(404);
    response.end();
  }
};
const server = createServer(serve);

test('CSV field selection validates and optionally defaults invalid package counts', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const uploads = [];
    await page.route('https://routing-api.localtest.me/**', route => {
      const name = new URL(route.request().url()).searchParams.get('name');
      if (route.request().method() === 'POST') uploads.push({ csv: route.request().postData(), name });
      const body = route.request().method() === 'POST' ? { id: name } : [];
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto('http://127.0.0.1:18090/');
    const counts = ['', '0', '-1', '1.5', '2147483648', '\uFEFF2', '2', '2147483647', '\u00852\u0085'];
    const csv = ['straat;nr.;postcode;gemeente;aantal;alternatief',
      ...counts.map((count, index) => `Teststraat;${index + 1};1000;Teststad;${count};3`)].join('\n');
    await page.locator('#csv-file').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    const warning = page.locator('.input-layout .error-notice');
    await warning.waitFor();
    assert.match(await warning.textContent(), /CSV-record 2.*6 levering/);
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.locator('#package-count-column').selectOption('5');
    assert.equal(await warning.count(), 0);
    await page.locator('#version-name').fill('../onveilig');
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.locator('#version-name').fill('Route middag');
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isEnabled(), true);
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.getByRole('heading', { name: 'Invoer opgeslagen' }).waitFor();
    assert.equal(uploads[0].name, 'Route middag');
    assert.deepEqual(uploads[0].csv.split('\r\n').slice(1).map(row => row.split(';')[6]), Array(9).fill('3'));
    await page.locator('#version-select').selectOption('new');
    await page.locator('#csv-file').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await warning.waitFor();
    await page.locator('#version-name').fill('route middag');
    assert.match(await page.locator('#version-name-help + .error-notice').textContent(), /bestaat al/);
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.locator('#version-name').fill('Route ochtend');
    await page.locator('#package-count-column').selectOption('4');
    await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').check();
    assert.match(await page.locator('.input-layout .success-notice').textContent(), /6 levering.*op 1/);
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.getByRole('heading', { name: 'Invoer opgeslagen' }).waitFor();
    assert.deepEqual(uploads[1].csv.split('\r\n').slice(1).map(row => row.split(';')[6]),
      ['1', '1', '1', '1', '1', '1', '2', '2147483647', '\u00852\u0085']);

    await page.locator('#version-select').selectOption('new');
    const missing = 'straat;nr.;postcode;gemeente\nTeststraat;1;1000;Teststad';
    await page.locator('#csv-file').setInputFiles({ name: 'zonder-aantal.csv', mimeType: 'text/csv', buffer: Buffer.from(missing) });
    await warning.waitFor();
    await page.locator('#version-name').fill('Route avond');
    assert.match(await warning.textContent(), /CSV-record 2/);
    assert.equal(await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').isChecked(), false);
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').check();
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.getByRole('heading', { name: 'Invoer opgeslagen' }).waitFor();
    assert.equal(uploads[2].csv.split('\r\n')[1].split(';')[6], '1');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('route controls filter lines and locations, retain clustering, and restore all routes', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const records = [2, 3, 4].map((number, index) => ({
      csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Test' },
      decision: 'accepted', selectedCandidateId: null, latitude: 50.9 + index * 0.01, longitude: 3.3 + index * 0.01,
      candidates: [], geocodingStatus: 'matched', geocodingReason: '', notes: ''
    }));
    const responses = {
      '/api/versions': ['legacy'],
      '/api/versions/legacy/address-check': { state: 'completed' },
      '/api/versions/legacy/review': { totalRecords: 3, pendingCount: 0, acceptedCount: 3, unresolvedCount: 0, readyForNextStep: true, records },
      '/api/versions/legacy/settings': { startLocation: null, settings: { nmbDrivers: '2' } },
      '/api/versions/legacy/matrix-calculation': { state: 'completed' },
      '/api/versions/legacy/route-calculation': { state: 'completed' },
      '/api/versions/legacy/driver-pdfs': { state: 'idle' },
      '/api/versions/legacy/route-maps': { state: 'idle' },
      '/api/versions/legacy/osm-geometry/status': { state: 'completed' },
      '/api/versions/legacy/osm-geometry': { type: 'FeatureCollection', features: [] },
      '/api/versions/legacy/routes': { metadata: { actualDifferenceSeconds: 0 }, totalDistanceMeters: 1000, routes: [] },
      '/api/versions/legacy/route-geometry': { type: 'FeatureCollection', features: [
        { type: 'Feature', properties: { driver: 1, records: [2, 3] }, geometry: { type: 'MultiLineString', coordinates: [[[3.3, 50.9], [3.31, 50.91]]] } },
        { type: 'Feature', properties: { driver: 2, records: [4] }, geometry: { type: 'MultiLineString', coordinates: [[[3.3, 50.9], [3.32, 50.92]]] } }
      ] }
    };
    await page.route('https://routing-api.localtest.me/**', route => {
      const body = responses[new URL(route.request().url()).pathname];
      return route.fulfill({ status: body ? 200 : 404, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body ?? {}) });
    });

    const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64');
    await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'image/png', body: tile }));
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('legacy');
    await page.getByRole('button', { name: 'Bekijk leverlocaties' }).click();
    const group = page.getByRole('group', { name: 'Routes op de kaart' });
    await group.waitFor();
    const map = page.locator('.map');
    const count = page.locator('.location-count');
    assert.equal(await count.textContent(), '3 op kaart');
    await group.getByRole('button', { name: 'Chauffeur 1' }).click();
    await page.locator('.map[data-render-state="ready"]').waitFor({ timeout: 30000 });
    assert.equal(await count.textContent(), '2 op kaart');
    assert.equal(await group.getByRole('button', { name: 'Chauffeur 1' }).getAttribute('aria-pressed'), 'true');
    const routeColors = await map.locator('canvas').evaluateAll(canvases => canvases.map(canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let green = 0, yellow = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === 126 && pixels[i + 1] === 178 && pixels[i + 2] === 109 && pixels[i + 3] > 0) green++;
        if (pixels[i] === 234 && pixels[i + 1] === 184 && pixels[i + 2] === 57 && pixels[i + 3] > 0) yellow++;
      }
      return { green, yellow };
    }));
    assert.ok(routeColors.some(color => color.green > 0));
    assert.ok(routeColors.every(color => color.yellow === 0));
    await page.locator('.map-options summary').click();
    await page.getByLabel('Leveradressen clusteren').check();
    await group.getByRole('button', { name: 'Chauffeur 2' }).click();
    await page.locator('.map[data-render-state="ready"]').waitFor({ timeout: 30000 });
    assert.equal(await count.textContent(), '1 op kaart');
    await group.getByRole('button', { name: 'Alle routes' }).click();
    await page.locator('.map[data-render-state="ready"]').waitFor({ timeout: 30000 });
    assert.equal(await count.textContent(), '3 op kaart');
    assert.equal(await group.getByRole('button', { name: 'Alle routes' }).getAttribute('aria-pressed'), 'true');
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('HTTPS UI requests the HTTPS API without mixed content', { skip: !process.env.UI_TEST_CERT_DIR }, async () => {
  const certificateDirectory = process.env.UI_TEST_CERT_DIR;
  const secureServer = createHttpsServer({
    cert: await readFile(join(certificateDirectory, 'routing.localtest.me.crt')),
    key: await readFile(join(certificateDirectory, 'routing.localtest.me.key')),
  }, serve);
  await new Promise(resolve => secureServer.listen(18443, '0.0.0.0', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    // The proxy integration test separately verifies trust and certificate selection.
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const mixedContent = [];
    page.on('console', message => {
      if (message.text().includes('Mixed Content')) mixedContent.push(message.text());
    });
    await page.route('https://routing-api.localtest.me/**', route => route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      contentType: 'application/json',
      body: '[]',
    }));
    const apiRequest = page.waitForRequest(request => request.url().startsWith('https://routing-api.localtest.me/'));
    await page.goto('https://routing.localtest.me:18443/');
    assert.equal(new URL((await apiRequest).url()).protocol, 'https:');
    assert.deepEqual(mixedContent, []);
  } finally {
    await browser.close();
    await new Promise(resolve => secureServer.close(resolve));
  }
});
