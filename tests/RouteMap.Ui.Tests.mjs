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

test('manual entry geocodes each address and saves the chosen locations', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const queries = [];
    let saved;
    const found = (street, houseNumber, osmId) => ({ label: `${street} ${houseNumber}, 1000 Teststad`, street, houseNumber,
      postcode: '1000', municipality: 'Teststad', latitude: 50, longitude: 4, osmType: 'N', osmId });
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body),
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } });
      if (request.method() === 'OPTIONS') return reply(204, {});
      if (path === '/api/geocode/search') {
        const { query } = request.postDataJSON();
        queries.push(query);
        return reply(200, query.startsWith('Teststraat')
          ? [found('Teststraat', '1', 1), { ...found('Teststraat', '', 2), label: 'Teststraat, 1000 Teststad' }]
          : [found('Andere straat', '9', 9)]);
      }
      if (path === '/api/manual-versions') {
        saved = request.postDataJSON();
        return reply(201, { id: saved.name });
      }
      if (path.endsWith('/review')) return reply(404, {});
      if (path.endsWith('/address-check')) return reply(request.method() === 'POST' ? 202 : 200, { state: 'running' });
      return reply(200, []);
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByLabel('Naam van de routeplanning').fill('Manueel');
    await page.getByRole('button', { name: 'Volgende' }).click();
    await page.getByRole('button', { name: 'Adressen manueel ingeven' }).click();
    const save = page.getByRole('button', { name: 'Invoer opslaan' });
    const search = page.getByRole('button', { name: 'Zoek', exact: true });
    const address = page.getByRole('searchbox', { name: 'Zoeken in Photon' });
    const results = page.getByRole('list', { name: 'Zoekresultaten' }).locator(':scope > li');
    assert.equal(await save.isDisabled(), true);
    assert.equal(await search.isDisabled(), true);

    await page.getByLabel('Aantal').fill('3');
    await address.fill('Teststraat 1 Teststad');
    await address.press('Enter');
    assert.equal(await results.nth(1).getByRole('button', { name: /^Gebruik deze locatie/ }).isDisabled(), true);
    await results.nth(0).getByRole('button', { name: /^Gebruik deze locatie/ }).click();
    assert.equal(await address.inputValue(), '');
    assert.equal(await page.getByLabel('Aantal').inputValue(), '1');
    for (const query of ['Andere straat 9', 'Andere straat 9']) {
      await address.fill(query);
      await search.click();
      await results.nth(0).getByRole('button', { name: /^Gebruik deze locatie/ }).click();
    }
    const entries = page.getByRole('list', { name: 'Ingegeven adressen' }).locator(':scope > li');
    await page.getByRole('button', { name: 'Verwijder adres 3' }).click();
    assert.equal(await entries.count(), 2);
    assert.equal(queries[0], 'Teststraat 1 Teststad');
    await save.click();
    await page.locator('.step-button[aria-current="step"]').filter({ hasText: 'Geocoding' }).waitFor();
    assert.equal(saved.name, 'Manueel');
    assert.deepEqual(saved.addresses.map(entry => [entry.street, entry.packageCount, entry.location.osmId]),
      [['Teststraat', 3, 1], ['Andere straat', 1, 9]]);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('CSV field selection validates and optionally defaults invalid package counts', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const uploads = [];
    const statusRequests = [];
    const starts = [];
    let failNextUpload = false;
    let checkStatus = null;
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const url = new URL(request.url());
      const name = url.searchParams.get('name');
      if (request.method() === 'POST') {
        if (url.pathname.endsWith('/address-check')) {
          starts.push(url.pathname);
          return route.fulfill({ status: 202, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{"state":"running"}' });
        }
        if (failNextUpload) {
          failNextUpload = false;
          return route.fulfill({ status: 500, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{}' });
        }
        uploads.push({ csv: request.postData(), name });
        return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify({ id: name }) });
      }
      if (url.pathname.endsWith('/review'))
        return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{}' });
      if (url.pathname.endsWith('/address-check')) statusRequests.push(url.pathname);
      const body = url.pathname.endsWith('/address-check') ? (checkStatus ?? { state: starts.includes(url.pathname) ? 'running' : 'idle' }) : [];
      return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto('http://127.0.0.1:18090/');
    const versionName = page.getByLabel('Naam van de routeplanning');
    const versionSelect = page.locator('#version-select');
    const addPlanning = page.getByRole('button', { name: 'Voeg nieuwe routeplanning toe' });
    const next = page.getByRole('button', { name: 'Volgende' });
    const previous = page.getByRole('button', { name: 'Vorige' });
    assert.equal(await versionName.isVisible(), true);
    assert.equal(await versionSelect.inputValue(), '');
    assert.equal(await versionSelect.locator('option[value="new"]').count(), 0);
    assert.equal(await addPlanning.isVisible(), true);
    assert.equal(await page.locator('#csv-file').count(), 0);
    assert.equal(await next.isDisabled(), true);
    await versionName.fill('../onveilig');
    assert.equal(await next.isDisabled(), true);
    await versionName.fill('Route middag');
    await next.click();
    assert.equal(await versionName.count(), 0);
    const file = page.locator('#csv-file');
    await file.setInputFiles({ name: 'ongeldig.csv', mimeType: 'text/csv', buffer: Buffer.from('straat;nr.;postcode;gemeente\nTeststraat;1;1000') });
    await page.getByText('CSV-record 2 heeft een onjuist aantal kolommen.').waitFor();
    assert.equal(await next.isDisabled(), true);
    await file.setInputFiles({ name: 'zonder-straat.csv', mimeType: 'text/csv', buffer: Buffer.from('straat;nr.;postcode;gemeente\n;1;1000;Teststad') });
    await page.getByRole('heading', { name: 'Adreskolommen' }).waitFor();
    await next.click();
    await page.getByText('CSV-record 2 mist een verplicht adresveld.').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Extra kolommen' }).count(), 0);
    await previous.click();
    const counts = ['', '0', '-1', '1.5', '2147483648', '\uFEFF2', '2', '2147483647', '\u00852\u0085'];
    const csv = ['straat;nr.;postcode;gemeente;aantal;alternatief;naam;rit;Opmerking;opmerking;bellen;klas',
      ...counts.map((count, index) => `Teststraat;${index + 1};1000;Teststad;${count};3;Bewoner;A;Groot;klein;ja;K1`)].join('\n');
    await file.setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.getByRole('heading', { name: 'Adreskolommen' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Voorbeeld' }).isVisible(), true);
    assert.ok((await page.getByRole('heading', { name: 'Voorbeeld' }).boundingBox()).y >
      (await page.locator('.input-actions').boundingBox()).y);
    assert.equal(await page.locator('.preview-table tbody tr').count(), 9);
    assert.equal(await page.locator('#package-count-column').count(), 0);
    await page.getByLabel('Huisnummer').selectOption('0');
    assert.equal(await next.isDisabled(), true);
    await page.getByLabel('Huisnummer').selectOption('1');
    await next.click();
    await page.getByRole('heading', { name: 'Extra kolommen' }).waitFor();
    assert.equal(await page.locator('.column-mapping select').count(), 2);
    for (const column of ['rit', 'naam', 'bellen', 'opmerking', 'klas'])
      assert.equal(await page.locator(`[id="extra-column-${column}"]`).count(), 0);
    const warning = page.locator('.input-layout .error-notice');
    await warning.waitFor();
    assert.match(await warning.textContent(), /CSV-record 2.*6 levering/);
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.locator('#package-count-column').selectOption('5');
    assert.equal(await warning.count(), 0);
    await previous.click();
    await previous.click();
    await previous.click();
    assert.equal(await versionName.inputValue(), 'Route middag');
    await next.click();
    assert.match(await page.getByText('Geselecteerd: test.csv').textContent(), /test\.csv/);
    await next.click();
    await next.click();
    assert.equal(await page.locator('#package-count-column').inputValue(), '5');
    assert.equal(await page.locator('#extra-column-Opmerking').inputValue(), '8');
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isEnabled(), true);
    failNextUpload = true;
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.getByText('Het invoerbestand kon niet worden opgeslagen.').waitFor();
    assert.match(await page.locator('.step-button[aria-current="step"]').textContent(), /Invoer/);
    assert.equal(await page.locator('.toast-region .success-notice').count(), 0);
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.locator('.step-button[aria-current="step"]').filter({ hasText: 'Geocoding' }).waitFor();
    const toast = page.locator('.toast-region .success-notice');
    await toast.waitFor();
    assert.equal(await toast.textContent(), '9 leveringen opgeslagen.');
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    assert.ok(statusRequests.includes('/api/versions/Route%20middag/address-check'));
    assert.deepEqual(starts, ['/api/versions/Route%20middag/address-check']);
    checkStatus = { state: 'running', phase: 'geocoding', completed: 5, total: 9 };
    await page.getByText('5/9 adressen gecontroleerd').waitFor();
    assert.equal(await page.getByLabel('Voortgang adrescontrole').getAttribute('value'), '5');
    checkStatus = { state: 'running', phase: 'geocoding', completed: 10, total: 9 };
    await page.getByText('De voortgang van de adrescontrole is ongeldig.').waitFor();
    assert.equal(await page.getByText('5/9 adressen gecontroleerd').count(), 0);
    checkStatus = { state: 'running', phase: 'geometry' };
    await page.getByText('Adrescontrole voltooid. Lokale geometrie wordt verwerkt...').waitFor();
    assert.equal(await page.getByText('5/9 adressen gecontroleerd').count(), 0);
    await toast.waitFor({ state: 'hidden', timeout: 7000 });
    assert.equal(uploads[0].name, 'Route middag');
    assert.deepEqual(uploads[0].csv.split('\r\n').slice(1).map(row => row.split(';')[6]), Array(9).fill('3'));
    assert.deepEqual(uploads[0].csv.split('\r\n')[1].split(';').filter((_, index) => [0, 1, 7, 8, 9, 10].includes(index)),
      ['A', 'Bewoner', 'ja', 'Groot', 'klein', 'K1']);
    await addPlanning.click();
    checkStatus = null;
    assert.equal(await versionSelect.inputValue(), '');
    await versionSelect.selectOption('Route middag');
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    await addPlanning.click();
    assert.equal(await versionSelect.inputValue(), '');
    assert.equal(await page.getByText('Lokale geometrie wordt verwerkt...', { exact: false }).count(), 0);
    await versionName.fill('route middag');
    assert.match(await page.locator('#version-name-help + .error-notice').textContent(), /bestaat al/);
    assert.equal(await next.isDisabled(), true);
    await versionName.fill('Route ochtend');
    await next.click();
    await file.setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.getByRole('heading', { name: 'Adreskolommen' }).waitFor();
    await next.click();
    await warning.waitFor();
    await page.locator('#package-count-column').selectOption('4');
    await page.locator('#extra-column-Opmerking').selectOption('');
    await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').check();
    assert.match(await page.locator('.input-layout .success-notice').textContent(), /6 levering.*op 1/);
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.locator('.step-button[aria-current="step"]').filter({ hasText: 'Geocoding' }).waitFor();
    assert.deepEqual(uploads[1].csv.split('\r\n').slice(1).map(row => row.split(';')[6]),
      ['1', '1', '1', '1', '1', '1', '2', '2147483647', '\u00852\u0085']);
    assert.deepEqual(uploads[1].csv.split('\r\n')[1].split(';').slice(8, 10), ['', 'klein']);

    await addPlanning.click();
    const missing = 'straat;nr.;postcode;gemeente\nTeststraat;1;1000;Teststad';
    await versionName.fill('Route avond');
    await next.click();
    await file.setInputFiles({ name: 'zonder-aantal.csv', mimeType: 'text/csv', buffer: Buffer.from(missing) });
    await page.getByRole('heading', { name: 'Adreskolommen' }).waitFor();
    await next.click();
    await warning.waitFor();
    assert.match(await warning.textContent(), /CSV-record 2/);
    assert.equal(await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').isChecked(), false);
    assert.equal(await page.getByRole('button', { name: 'Invoer opslaan' }).isDisabled(), true);
    await page.getByLabel('Ontbrekende of ongeldige aantallen vervangen door 1').check();
    await page.getByRole('button', { name: 'Invoer opslaan' }).click();
    await page.locator('.step-button[aria-current="step"]').filter({ hasText: 'Geocoding' }).waitFor();
    assert.equal(await toast.textContent(), '1 levering opgeslagen.');
    assert.equal(uploads[2].csv.split('\r\n')[1].split(';')[6], '1');
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    assert.deepEqual(starts, [
      '/api/versions/Route%20middag/address-check',
      '/api/versions/Route%20ochtend/address-check',
      '/api/versions/Route%20avond/address-check'
    ]);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('planning management shows summaries and confirms deletion without affecting other plans', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const versions = ['Actief', 'Oud'];
    let attempts = 0;
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, versions);
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/review')) return reply(200, { totalRecords: 3, pendingCount: 1, acceptedCount: 1, unresolvedCount: 1, readyForNextStep: false, records: [] });
      if (path.endsWith('/summary')) return reply(200, path.includes('/Actief/')
        ? { id: 'Actief', deliveries: 3, hasReview: true, accepted: 1, pending: 1, unresolved: 1 }
        : { id: 'Oud', deliveries: 5, hasReview: false, accepted: null, pending: null, unresolved: null });
      if (request.method() === 'DELETE' && path.endsWith('/Actief')) {
        attempts++;
        if (attempts === 1) return reply(409, { detail: 'Deze planning wordt nog verwerkt.' });
        return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } });
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('Actief');
    await page.getByText('Alle adressen moeten bevestigd zijn om door te gaan').waitFor();
    await page.getByRole('button', { name: 'Beheer routeplanningen' }).click();
    await page.getByRole('heading', { name: 'Routeplanningen beheren' }).waitFor();
    const active = page.locator('.planning-list li').filter({ hasText: 'Actief' });
    const old = page.locator('.planning-list li').filter({ hasText: 'Oud' });
    await active.getByText('3 leveringen', { exact: false }).waitFor();
    assert.match(await active.textContent(), /1 bevestigd.*1 open.*1 onopgelost/);
    await old.getByText('Nog geen adrescontrole').waitFor();
    await active.getByRole('button', { name: 'Verwijder', exact: true }).click();
    await active.getByRole('button', { name: 'Annuleren' }).click();
    assert.equal(attempts, 0);
    await active.getByRole('button', { name: 'Verwijder', exact: true }).click();
    assert.match(await active.textContent(), /definitief verwijderd/);
    await active.getByRole('button', { name: 'Definitief verwijderen' }).click();
    await page.getByText('Deze planning wordt nog verwerkt.').waitFor();
    assert.equal(await active.count(), 1);
    await active.getByRole('button', { name: 'Definitief verwijderen' }).click();
    await active.waitFor({ state: 'detached' });
    assert.equal(attempts, 2);
    assert.equal(await old.count(), 1);
    await page.getByRole('button', { name: 'Terug naar planning' }).click();
    assert.equal(await page.locator('#version-select').inputValue(), '');
    assert.equal(await page.locator('#version-select option[value="Actief"]').count(), 0);
    assert.equal(await page.locator('#version-select option[value="Oud"]').count(), 1);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('missing address checks start automatically without repeating failed or completed checks', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const starts = [];
    const statusCounts = new Map();
    const running = new Set();
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = { 'access-control-allow-origin': '*' };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, ['Retry', 'Existing', 'Busy', 'Conflict', 'Unavailable', 'Failed']);
      const version = path.split('/')[3];
      if (path.endsWith('/review')) {
        if (version === 'Existing')
          return reply(200, { totalRecords: 0, pendingCount: 0, acceptedCount: 0, unresolvedCount: 0, readyForNextStep: false, records: [] });
        return reply(404, {});
      }
      if (path.endsWith('/address-check') && request.method() === 'POST') {
        starts.push(version);
        if (version === 'Retry' && starts.filter(item => item === version).length === 1)
          return reply(503, { detail: 'Geocoder niet beschikbaar.' });
        if (version === 'Conflict' && starts.filter(item => item === version).length === 1)
          return reply(409, { detail: 'Er loopt al een adrescontrole.' });
        running.add(version);
        return reply(202, { state: 'running' });
      }
      if (path.endsWith('/address-check')) {
        const count = (statusCounts.get(version) ?? 0) + 1;
        statusCounts.set(version, count);
        if (version === 'Unavailable' && count === 1) return reply(503, {});
        const state = running.has(version) ? 'running'
          : (version === 'Busy' && count === 1) || (version === 'Conflict' && count === 2) ? 'busy'
          : version === 'Failed' ? 'failed' : 'idle';
        return reply(200, { state });
      }
      return reply(404, {});
    });

    await page.goto('http://127.0.0.1:18090/');
    const select = page.locator('#version-select');
    await select.selectOption('Retry');
    await page.getByText('Geocoder niet beschikbaar.').waitFor();
    await page.waitForTimeout(2300);
    assert.equal(starts.filter(version => version === 'Retry').length, 1);
    await page.getByRole('button', { name: 'Voer nu uit...' }).click();
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    assert.equal(starts.filter(version => version === 'Retry').length, 2);

    await select.selectOption('Existing');
    await page.getByLabel('Samenvatting').waitFor();
    assert.equal(starts.filter(version => version === 'Existing').length, 0);

    await select.selectOption('Busy');
    await page.getByText('Er loopt een adrescontrole voor een andere versie.').waitFor();
    await page.getByText('Automatische adrescontrole loopt...').waitFor({ timeout: 10000 });
    assert.equal(starts.filter(version => version === 'Busy').length, 1);

    await select.selectOption('Conflict');
    await page.getByText('Er loopt een adrescontrole voor een andere versie.').waitFor();
    await page.getByText('Automatische adrescontrole loopt...').waitFor({ timeout: 10000 });
    assert.equal(starts.filter(version => version === 'Conflict').length, 2);

    await select.selectOption('Unavailable');
    await page.getByText('De status van de adrescontrole is niet beschikbaar.').waitFor();
    await page.getByText('Automatische adrescontrole loopt...').waitFor({ timeout: 10000 });
    assert.equal(starts.filter(version => version === 'Unavailable').length, 1);

    await select.selectOption('Failed');
    await page.getByText('De automatische adrescontrole is mislukt. Probeer opnieuw.').waitFor();
    await page.waitForTimeout(2300);
    assert.equal(starts.filter(version => version === 'Failed').length, 0);
    assert.equal(await page.getByRole('button', { name: 'Voer nu uit...' }).isEnabled(), true);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('candidate buttons save the selected location directly and handle errors', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const candidate = (candidateId, street, geometryIsValid) => ({
      candidateId, street, name: '', houseNumber: '1', postcode: '1000', municipality: 'Teststad',
      countryCode: 'BE', matchedFields: [], matchedFieldCount: 0, discoveryMethod: '',
      houseNumberMatchMode: '', isStrongAddressMatch: false, geometryIsValid,
      latitude: geometryIsValid ? 50.9 : null, longitude: geometryIsValid ? 3.3 : null
    });
    const records = [2, 3].map(number => ({
      csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Teststad' },
      decision: 'pending', selectedCandidateId: null, latitude: null, longitude: null,
      candidates: [candidate('N/1', 'Eerste', true), candidate('N/2', 'Tweede', true), candidate('N/3', 'Ongeldig', false)],
      geocodingStatus: 'ambiguous', geocodingReason: '', notes: '', reviewedAtUtc: null
    }));
    const review = () => ({
      totalRecords: 2, pendingCount: records.filter(record => record.decision === 'pending').length,
      acceptedCount: records.filter(record => record.decision === 'accepted').length,
      unresolvedCount: records.filter(record => record.decision === 'unresolved').length,
      readyForNextStep: records.every(record => record.decision === 'accepted'), records
    });
    const requests = [];
    let geometryStarts = 0;
    let geometryReady = false;
    let releaseSave;
    const saveGate = new Promise(resolve => { releaseSave = resolve; });
    await page.route('https://routing-api.localtest.me/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, ['legacy']);
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/osm-geometry/status')) return reply(200, { state: geometryReady ? 'completed' : 'idle' });
      if (path.endsWith('/osm-geometry')) {
        if (request.method() === 'POST') {
          geometryStarts++;
          geometryReady = true;
          return reply(202, { state: 'running' });
        }
        return reply(geometryReady ? 200 : 404, geometryReady ? { type: 'FeatureCollection', features: [] } : {});
      }
      if (request.method() === 'GET' && path.endsWith('/review')) return reply(200, review());
      if (request.method() === 'PUT' && /\/review\/\d+$/.test(path)) {
        const body = request.postDataJSON();
        requests.push({ path, body });
        if (requests.length === 1) return reply(500, { detail: 'Opslaan mislukt.' });
        if (requests.length === 2) await saveGate;
        const record = records.find(item => item.csvRecordNumber === Number(path.split('/').pop()));
        Object.assign(record, { decision: body.decision, selectedCandidateId: body.candidateId, notes: body.notes });
        return reply(200, review());
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('legacy');
    const first = page.getByRole('button', { name: 'Gebruik deze locatie: Eerste 1' });
    const second = page.getByRole('button', { name: 'Gebruik deze locatie: Tweede 1' });
    await first.waitFor();
    assert.equal(await page.locator('input[type="radio"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Bevestig locatie' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Gebruik deze locatie: Ongeldig 1' }).isDisabled(), true);
    await page.locator('#review-notes').fill('Controle');
    await first.click();
    await page.getByText('Opslaan mislukt.').waitFor();
    assert.equal(await second.isEnabled(), true);
    const pendingRequest = page.waitForRequest(request => request.method() === 'PUT' && request.postDataJSON()?.candidateId === 'N/2');
    await second.click();
    await pendingRequest;
    assert.equal(await first.isDisabled(), true);
    assert.equal(await second.isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Alles', exact: true }).isDisabled(), true);
    releaseSave();
    await page.getByText('Locatie bevestigd en opgeslagen.').waitFor();
    assert.deepEqual(requests.slice(0, 2), [
      { path: '/api/versions/legacy/review/2', body: { decision: 'accepted', candidateId: 'N/1', notes: 'Controle' } },
      { path: '/api/versions/legacy/review/2', body: { decision: 'accepted', candidateId: 'N/2', notes: 'Controle' } }
    ]);
    assert.match(await page.locator('.detail-heading .eyebrow').textContent(), /CSV-rij 3/);
    await page.getByRole('button', { name: 'Markeer onopgelost' }).click();
    await page.getByText('Geef een korte reden op voordat je het adres onopgelost markeert.').waitFor();
    await page.locator('#review-notes').fill('Niet gevonden');
    await page.getByRole('button', { name: 'Markeer onopgelost' }).click();
    await page.getByText('Onopgelost gemarkeerd en opgeslagen.').waitFor();
    assert.equal(geometryStarts, 0);
    assert.deepEqual(requests[2], {
      path: '/api/versions/legacy/review/3',
      body: { decision: 'unresolved', candidateId: null, notes: 'Niet gevonden' }
    });
    const geometryStart = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/osm-geometry'));
    await page.getByRole('button', { name: 'Gebruik deze locatie: Eerste 1' }).click();
    await geometryStart;
    assert.equal(geometryStarts, 1);
    await page.getByText('Locatie bevestigd en opgeslagen.').waitFor();
    assert.equal(await page.locator('.record-row').count(), 0);
    assert.equal(await page.locator('[aria-label="Adres beoordelen"]').count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'Geen adressen in dit filter' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Ga naar Routeplanning' }).isVisible(), true);
    await page.getByRole('button', { name: 'Alles', exact: true }).click();
    await page.locator('.record-row').filter({ hasText: 'CSV-rij 2' }).click();
    assert.match(await page.locator('.candidate.chosen').textContent(), /Tweede/);
    await page.getByRole('button', { name: 'Onopgelost', exact: true }).click();
    assert.equal(await page.locator('[aria-label="Adres beoordelen"]').count(), 0);
    await page.getByRole('button', { name: 'Gereed', exact: true }).click();
    assert.match(await page.locator('.record-row.selected').textContent(), /CSV-rij 2/);
    assert.match(await page.locator('.detail-heading .eyebrow').textContent(), /CSV-rij 2/);
    geometryReady = false;
    await page.reload();
    const restartedGeometry = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/osm-geometry'));
    await page.locator('#version-select').selectOption('legacy');
    await restartedGeometry;
    assert.equal(geometryStarts, 2);
    await page.getByRole('heading', { name: 'Geen adressen in dit filter' }).waitFor();
    assert.equal(await page.locator('[aria-label="Adres beoordelen"]').count(), 0);
    await page.reload();
    const loadedGeometry = page.waitForResponse(response => response.request().method() === 'GET' && response.url().endsWith('/osm-geometry') && response.status() === 200);
    await page.locator('#version-select').selectOption('legacy');
    await loadedGeometry;
    assert.equal(geometryStarts, 2);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('review confirmations are temporary toasts and do not move the layout', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.clock.install();
    const records = [2, 3, 4].map(number => ({
      csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Teststad' },
      decision: 'pending', selectedCandidateId: null, latitude: null, longitude: null,
      candidates: [{ candidateId: 'N/1', street: 'Teststraat', name: '', houseNumber: '1', postcode: '1000', municipality: 'Teststad',
        countryCode: 'BE', matchedFields: [], matchedFieldCount: 0, discoveryMethod: '', houseNumberMatchMode: '',
        isStrongAddressMatch: false, geometryIsValid: true, latitude: 50.9, longitude: 3.3 }],
      geocodingStatus: 'ambiguous', geocodingReason: '', notes: '', reviewedAtUtc: null
    }));
    const review = () => ({
      totalRecords: records.length, pendingCount: records.filter(record => record.decision === 'pending').length,
      acceptedCount: records.filter(record => record.decision === 'accepted').length, unresolvedCount: 0,
      readyForNextStep: false, records
    });
    await page.route('https://routing-api.localtest.me/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, ['legacy']);
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (request.method() === 'GET' && path.endsWith('/review')) return reply(200, review());
      if (request.method() === 'PUT' && /\/review\/\d+$/.test(path)) {
        const record = records.find(item => item.csvRecordNumber === Number(path.split('/').pop()));
        Object.assign(record, { decision: 'accepted', selectedCandidateId: 'N/1' });
        return reply(200, review());
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('legacy');
    const layout = page.locator('.review-layout');
    await layout.waitFor();
    const layoutTop = () => layout.evaluate(node => node.getBoundingClientRect().top + window.scrollY);
    const initialTop = await layoutTop();
    const toast = page.locator('.toast-region .success-notice');
    await page.getByRole('button', { name: 'Gebruik deze locatie: Teststraat 1' }).click();
    await toast.waitFor();
    assert.equal(await toast.textContent(), 'Locatie bevestigd en opgeslagen.');
    assert.equal(await layoutTop(), initialTop);
    await page.clock.fastForward(3000);
    await page.getByRole('button', { name: 'Gebruik deze locatie: Teststraat 1' }).click();
    await page.locator('.detail-heading .eyebrow').filter({ hasText: 'CSV-rij 4' }).waitFor();
    await page.clock.fastForward(1500);
    assert.equal(await toast.isVisible(), true);
    assert.equal(await layoutTop(), initialTop);
    await page.clock.fastForward(3000);
    assert.equal(await toast.count(), 0);
    assert.equal(await layoutTop(), initialTop);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('manual search highlights and prioritizes results including existing candidates', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const candidate = (candidateId, street, discoveryMethod = '') => ({
      candidateId, street, name: '', houseNumber: '1', postcode: '1000', municipality: 'Teststad',
      countryCode: 'BE', matchedFields: [], matchedFieldCount: 0, discoveryMethod,
      houseNumberMatchMode: '', isStrongAddressMatch: false, geometryIsValid: true, latitude: 50.9, longitude: 3.3
    });
    const records = [2, 3].map(number => ({
      csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Teststad' },
      decision: 'pending', selectedCandidateId: null, latitude: null, longitude: null,
      candidates: [candidate('N/1', 'Bestaand'), candidate('N/2', 'Overig')],
      geocodingStatus: 'ambiguous', geocodingReason: '', notes: '', reviewedAtUtc: null
    }));
    const review = () => ({ totalRecords: 2, pendingCount: 2, acceptedCount: 0, unresolvedCount: 0, readyForNextStep: false, records });
    let searchCount = 0;
    let releaseSearch;
    const searchGate = new Promise(resolve => { releaseSearch = resolve; });
    await page.route('https://routing-api.localtest.me/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, ['legacy']);
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (request.method() === 'GET' && path.endsWith('/review')) return reply(200, review());
      if (request.method() === 'POST' && path.endsWith('/review/2/search')) {
        searchCount++;
        if (searchCount === 1) {
          await searchGate;
          records[0].candidates.push(candidate('N/3', 'Nieuw', 'manual_search'));
          return reply(200, { review: review(), resultsReturned: 2, newCandidatesAdded: 1, candidateIds: ['N/3', 'n/1'] });
        }
        return reply(200, { review: review(), resultsReturned: 1, newCandidatesAdded: 0, candidateIds: ['N/1'] });
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('legacy');
    const panel = page.locator('.manual-search');
    const candidates = page.locator('.candidate');
    await panel.waitFor();
    assert.equal(await panel.evaluate(node => node.classList.contains('search-highlight')), false);
    const request = page.waitForRequest(item => item.method() === 'POST' && item.url().endsWith('/review/2/search'));
    await page.getByRole('button', { name: 'Zoek', exact: true }).click();
    await request;
    assert.equal(await panel.evaluate(node => node.classList.contains('search-highlight')), true);
    assert.equal(await page.locator('.record-row').last().isDisabled(), true);
    releaseSearch();
    await page.getByText('Photon vond 2 resultaten; 1 nieuwe kandidaten toegevoegd.').waitFor();
    assert.deepEqual(await candidates.locator('.candidate-topline strong').allTextContents(), ['Nieuw 1', 'Bestaand 1', 'Overig 1']);
    assert.equal(await candidates.nth(0).evaluate(node => node.classList.contains('search-highlight')), true);
    assert.equal(await candidates.nth(1).evaluate(node => node.classList.contains('search-highlight')), true);
    assert.equal(await candidates.nth(2).evaluate(node => node.classList.contains('search-highlight')), false);
    const border = node => getComputedStyle(node).borderTopColor;
    assert.equal(await panel.evaluate(border), await candidates.nth(0).evaluate(border));
    assert.equal(await panel.evaluate(border), await candidates.nth(1).evaluate(border));
    await page.getByRole('button', { name: 'Zoek', exact: true }).click();
    await page.getByText('Photon vond 1 resultaten; er waren geen nieuwe kandidaten.').waitFor();
    assert.deepEqual(await candidates.locator('.candidate-topline strong').allTextContents(), ['Bestaand 1', 'Nieuw 1', 'Overig 1']);
    await page.locator('.record-row').filter({ hasText: 'CSV-rij 3' }).click();
    assert.equal(await panel.evaluate(node => node.classList.contains('search-highlight')), false);
    assert.equal(await page.locator('.candidate.search-highlight').count(), 0);
    await page.locator('.record-row').filter({ hasText: 'CSV-rij 2' }).click();
    assert.equal(await panel.evaluate(node => node.classList.contains('search-highlight')), true);
    assert.equal(await page.locator('.candidate.search-highlight').count(), 2);
    await page.reload();
    await page.locator('#version-select').selectOption('legacy');
    await panel.waitFor();
    assert.deepEqual(await candidates.locator('.candidate-topline strong').allTextContents(), ['Nieuw 1', 'Bestaand 1', 'Overig 1']);
    assert.equal(await page.locator('.candidate.search-highlight').count(), 1);
    assert.equal(await panel.evaluate(node => node.classList.contains('search-highlight')), true);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('route setup wizard persists ordered settings, resumes and supports later editing', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const records = [2, 3, 4].map(number => ({
      csvRecordNumber: number, address: { street: 'Teststraat', houseNumber: String(number), postcode: '1000', municipality: 'Teststad' },
      decision: 'accepted', selectedCandidateId: null, latitude: 50.9, longitude: 3.3,
      candidates: [], geocodingStatus: 'matched', geocodingReason: '', notes: ''
    }));
    const store = {
      nieuwplan: { startLocation: null, settings: {} },
      oudplan: { startLocation: { label: 'Oud depot', latitude: 50.9, longitude: 3.3 }, settings: { nmbDrivers: '2' } }
    };
    const requests = [];
    let failCapacity = true;
    let failCompletion = true;
    const depot = { label: 'Testdepot', latitude: 50.9, longitude: 3.3 };
    await page.route('https://routing-api.localtest.me/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, Object.keys(store));
      const version = path.split('/')[3];
      const data = store[version];
      if (!data) return reply(404, {});
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/review')) return reply(200, { totalRecords: 3, pendingCount: 0, acceptedCount: 3, unresolvedCount: 0, readyForNextStep: true, records });
      if (path.endsWith('/settings') && request.method() === 'GET') return reply(200, data);
      if (path.endsWith('/start-location/search')) return reply(200, [depot]);
      if (path.endsWith('/start-location') && request.method() === 'DELETE') {
        delete data.startLocation;
        return reply(204, {});
      }
      if (path.endsWith('/start-location') && request.method() === 'PUT') {
        data.startLocation = request.postDataJSON();
        return reply(200, data.startLocation);
      }
      if (request.method() === 'PUT' && path.includes('/settings/')) {
        const key = path.split('/').pop();
        const value = request.postDataJSON().value;
        requests.push({ key, value });
        if (key === 'Capacity' && failCapacity) { failCapacity = false; return reply(500, {}); }
        if (key === 'routeSetupState' && value === 'complete' && failCompletion) { failCompletion = false; return reply(500, {}); }
        data.settings[key] = value;
        return reply(200, { value });
      }
      if (path.endsWith('/osm-geometry')) return reply(200, { type: 'FeatureCollection', features: [] });
      return reply(200, { state: 'idle' });
    });
    await page.route('https://tile.openstreetmap.org/**', route => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==', 'base64') }));
    await page.goto('http://127.0.0.1:18090/');
    await page.locator('#version-select').selectOption('nieuwplan');
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
    await page.getByRole('heading', { name: 'Routeplanning instellen' }).waitFor();
    assert.equal(store.nieuwplan.settings.routeSetupState, 'in-progress');
    const next = page.getByRole('button', { name: 'Volgende', exact: true });
    assert.equal(await next.isDisabled(), true);
    assert.equal(await page.locator('.map').count(), 0);
    const startSearch = page.getByRole('searchbox', { name: 'Zoeken in Photon' });
    const chooseDepot = async () => {
      await startSearch.fill('Testdepot');
      await page.getByRole('button', { name: 'Zoek', exact: true }).click();
      await page.getByRole('button', { name: /^Gebruik deze locatie/ }).click();
      await page.getByRole('button', { name: 'Verwijderen' }).waitFor();
      assert.equal(await startSearch.count(), 0);
    };
    await chooseDepot();
    await page.getByRole('button', { name: 'Verwijderen' }).click();
    await startSearch.waitFor();
    await chooseDepot();
    await next.click();
    await page.getByLabel('Aantal chauffeurs', { exact: true }).fill('4');
    assert.equal(await next.isDisabled(), true);
    await page.getByLabel('Aantal chauffeurs', { exact: true }).fill('2');
    await next.click();
    await page.getByLabel('Capaciteit per chauffeur (pakketten per rit)').waitFor();
    assert.equal(store.nieuwplan.settings.nmbDrivers, '2');
    await page.reload();
    await page.locator('#version-select').selectOption('nieuwplan');
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
    await page.getByRole('heading', { name: 'Routeplanning instellen' }).waitFor();
    assert.equal(await page.getByText('Testdepot', { exact: true }).isVisible(), true);
    await next.click();
    assert.equal(await page.getByLabel('Aantal chauffeurs', { exact: true }).inputValue(), '2');
    await next.click();
    const capacity = page.getByLabel('Capaciteit per chauffeur (pakketten per rit)');
    await capacity.fill('0');
    assert.equal(await next.isDisabled(), true);
    await capacity.fill('35');
    await next.click();
    await page.getByText("'Capacity' kon niet worden opgeslagen.").waitFor();
    assert.equal(await capacity.isVisible(), true);
    await next.click();
    const reload = page.getByLabel('Laadtijd depot (seconden)', { exact: true });
    await reload.waitFor();
    await page.getByRole('button', { name: 'Vorige', exact: true }).click();
    assert.equal(await capacity.inputValue(), '35');
    await next.click();
    await reload.waitFor();
    assert.equal(await page.getByLabel('Maximaal tijdsverschil (minuten)').inputValue(), '20');
    await reload.fill('-1');
    assert.equal(await page.getByRole('button', { name: 'Instellingen opslaan' }).isDisabled(), true);
    await reload.fill('45');
    await page.getByRole('button', { name: 'Instellingen opslaan' }).click();
    await page.getByText('De routewizard kon niet worden afgerond.').waitFor();
    assert.equal(store.nieuwplan.settings.routeSetupState, 'in-progress');
    assert.equal(store.nieuwplan.settings.maxDifferenceMinutes, '20');
    assert.equal(await page.locator('.map').count(), 0);
    await page.getByRole('button', { name: 'Instellingen opslaan' }).click();
    await page.getByRole('heading', { name: 'Routeberekening' }).waitFor();
    assert.deepEqual(store.nieuwplan.settings, { routeSetupState: 'complete', nmbDrivers: '2', Capacity: '35', reloadSeconds: '45', maxDifferenceMinutes: '20' });
    assert.equal(requests.filter(item => item.key === 'reloadSeconds').length, 1);
    const settingsPanel = page.locator('section.settings-disclosure');
    const settingsToggle = page.getByRole('button', { name: 'Instellingen', exact: true });
    assert.equal(await settingsPanel.count(), 1);
    assert.equal(await settingsToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await settingsPanel.locator('#route-settings').isVisible(), false);
    await settingsToggle.click();
    assert.equal(await settingsToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await settingsPanel.locator('.disclosure-icon.expanded').count(), 1);
    assert.equal(await settingsPanel.locator('#route-settings').isVisible(), true);
    await settingsToggle.press('Space');
    assert.equal(await settingsToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await settingsPanel.locator('#route-settings').isVisible(), false);
    assert.equal(await settingsPanel.locator('.disclosure-icon.expanded').count(), 0);
    await settingsToggle.press('Enter');
    assert.equal(await settingsToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.getByText('Testdepot', { exact: true }).isVisible(), true);
    assert.equal(await page.getByLabel('Aantal Chauffeurs', { exact: true }).inputValue(), '2');
    assert.equal(await page.getByLabel('Capaciteit', { exact: true }).inputValue(), '35');
    assert.equal(await page.getByLabel('Laadtijd depot (sec)', { exact: true }).inputValue(), '45');
    const difference = page.getByLabel('Maximaal tijdsverschil (min)', { exact: true });
    assert.equal(await difference.inputValue(), '20');
    await difference.fill('25');
    await difference.locator('..').getByRole('button', { name: 'Opslaan' }).click();
    await page.waitForFunction(() => document.querySelector('#setting-maxDifferenceMinutes')?.parentElement?.querySelector('button')?.disabled);
    assert.equal(store.nieuwplan.settings.maxDifferenceMinutes, '25');
    await page.locator('#version-select').selectOption('oudplan');
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
    await page.getByRole('heading', { name: 'Routeberekening' }).waitFor();
    await page.getByRole('button', { name: 'Instellingen', exact: true }).click();
    assert.equal(await page.getByLabel('Maximaal tijdsverschil (min)', { exact: true }).inputValue(), '30');
    assert.deepEqual(store.oudplan.settings, { nmbDrivers: '2' });
    await page.locator('#version-select').selectOption('nieuwplan');
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
    await page.getByRole('heading', { name: 'Routeberekening' }).waitFor();
    await page.getByRole('button', { name: 'Instellingen', exact: true }).click();
    assert.equal(await page.getByLabel('Maximaal tijdsverschil (min)', { exact: true }).inputValue(), '25');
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
      '/api/versions/legacy/settings': { startLocation: { label: 'Testdepot', latitude: 50.9, longitude: 3.3 }, settings: { nmbDrivers: '2' } },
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
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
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
