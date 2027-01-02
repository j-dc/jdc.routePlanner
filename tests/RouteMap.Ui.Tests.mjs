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

async function routeApi(page, handler) {
  const set = { id: 'set-1', name: 'Standaard', products: ['Brood', 'Fruit', 'Pakket'] };
  await page.route('https://routing-api.localtest.me/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/product-sets' || path.endsWith('/product-set')) {
      return route.fulfill({ status: 200, contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' },
        body: JSON.stringify(path === '/api/product-sets' ? [set] : set) });
    }
    return handler(route);
  });
}

const buttonStyle = locator => locator.evaluate(button => {
  const style = getComputedStyle(button);
  return [style.minHeight, style.padding, style.borderRadius, style.fontSize, style.fontWeight];
});

test('product sets can be created, edited and deleted', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    let sets = [];
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS' };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json',
        ...(status === 204 ? {} : { body: JSON.stringify(body) }) });
      if (request.method() === 'OPTIONS') return reply(204);
      if (path === '/api/versions') return reply(200, []);
      if (path === '/api/product-sets' && request.method() === 'GET') return reply(200, sets);
      if (path === '/api/product-sets' && request.method() === 'POST') {
        sets = [{ id: 'set-1', ...request.postDataJSON() }];
        return reply(201, sets[0]);
      }
      if (path === '/api/product-sets/set-1' && request.method() === 'PUT') {
        sets = [{ id: 'set-1', ...request.postDataJSON() }];
        return reply(200, sets[0]);
      }
      if (path === '/api/product-sets/set-1' && request.method() === 'DELETE') {
        sets = [];
        return reply(204);
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    for (const width of [1280, 800]) {
      await page.setViewportSize({ width, height: 800 });
      const planningButton = await page.getByRole('button', { name: 'Beheer routeplanningen' }).boundingBox();
      const productButton = await page.getByRole('button', { name: 'Beheer productensets' }).boundingBox();
      assert.ok(planningButton && productButton);
      assert.equal(productButton.y, planningButton.y);
      assert.ok(productButton.x >= planningButton.x + planningButton.width);
    }
    await page.getByRole('button', { name: 'Beheer productensets' }).click();
    const standardStyle = await buttonStyle(page.getByRole('button', { name: 'Beheer routeplanningen' }));
    assert.deepEqual(await buttonStyle(page.getByRole('button', { name: 'Nieuwe productenset' })), standardStyle);
    await page.getByRole('button', { name: 'Nieuwe productenset' }).click();
    assert.deepEqual(await buttonStyle(page.getByRole('button', { name: 'Bewaar set' })), standardStyle);
    assert.deepEqual(await buttonStyle(page.getByRole('button', { name: 'Annuleren' })), standardStyle);
    assert.equal(await page.getByRole('button', { name: 'Bewaar set' }).evaluate(button => getComputedStyle(button).cursor), 'not-allowed');
    await page.getByLabel('Naam van de set').fill('Ontbijt');
    await page.getByLabel('Producten, één naam per regel').fill('Brood\nFruit');
    await page.getByRole('button', { name: 'Bewaar set' }).click();
    await page.getByLabel('Productensets').getByText('Ontbijt', { exact: true }).waitFor();
    assert.deepEqual(await buttonStyle(page.getByRole('button', { name: 'Bewerken' })), standardStyle);
    assert.deepEqual(await buttonStyle(page.getByLabel('Productensets').getByRole('button', { name: 'Verwijderen' })), standardStyle);
    assert.deepEqual(sets[0].products, ['Brood', 'Fruit']);
    await page.getByRole('button', { name: 'Bewerken' }).click();
    await page.getByLabel('Producten, één naam per regel').fill('');
    await page.getByRole('button', { name: 'Bewaar set' }).click();
    await page.getByText('(0 producten)', { exact: false }).waitFor();
    assert.deepEqual(sets[0].products, []);
    page.once('dialog', dialog => dialog.accept());
    await page.getByLabel('Productensets').getByRole('button', { name: 'Verwijderen' }).click();
    await page.waitForFunction(() => !document.querySelector('#new-product-set option[value="set-1"]'));
    assert.deepEqual(sets, []);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('a planning is created with a name and set, survives reload and accepts its first address', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const creates = [];
    let deliveries = [];
    let saved = false;
    let submitted;
    let checkStarted = false;
    let checkRequests = 0;
    await routeApi(page, route => {
      const request = route.request();
      const url = new URL(request.url());
      const reply = (status, body) => route.fulfill({ status, contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' }, body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return reply(204, {});
      if (url.pathname === '/api/versions' && request.method() === 'GET') return reply(200, saved ? ['Nieuw'] : []);
      if (url.pathname === '/api/versions/create-empty' && request.method() === 'POST') {
        creates.push(request.postDataJSON());
        if (creates.length === 1) return reply(409, { detail: 'Deze versienaam bestaat al.' });
        saved = true;
        return reply(201, { id: 'Nieuw' });
      }
      if (url.pathname.endsWith('/deliveries') && request.method() === 'PUT') {
        submitted = request.postDataJSON();
        deliveries = submitted.deliveries;
      }
      if (url.pathname.endsWith('/deliveries')) return reply(200, {
        inputHash: 'hash', deliveries: deliveries.map((delivery, index) => ({ csvRecordNumber: index + 2, delivery }))
      });
      if (url.pathname.endsWith('/review')) return reply(404, {});
      if (url.pathname.endsWith('/address-check') && request.method() === 'POST') {
        checkRequests++;
        checkStarted = true;
        return reply(202, { state: 'running' });
      }
      if (url.pathname.endsWith('/address-check')) {
        checkRequests++;
        return reply(200, { state: checkStarted ? 'running' : 'idle' });
      }
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByRole('heading', { name: 'Nieuwe routeplanning' }).waitFor();
    const create = page.getByRole('button', { name: 'Maak routeplanning' });
    const standardStyle = await buttonStyle(page.getByRole('button', { name: 'Beheer routeplanningen' }));
    assert.deepEqual(await buttonStyle(create), standardStyle);
    assert.equal(await create.isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Voeg adres toe' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Importeer CSV' }).count(), 0);
    await page.getByLabel('Naam van de routeplanning').fill('../onveilig');
    assert.equal(await create.isDisabled(), true);
    await page.getByLabel('Naam van de routeplanning').fill('Nieuw');
    await page.locator('#new-product-set').selectOption('set-1');
    await create.click();
    await page.getByText('Deze versienaam bestaat al.').waitFor();
    await create.click();
    await page.getByText('Geen leveringen. Voeg een adres toe of importeer een CSV-bestand.').waitFor();
    assert.deepEqual(creates, [{ name: 'Nieuw', productSetId: 'set-1' }, { name: 'Nieuw', productSetId: 'set-1' }]);
    assert.equal(checkStarted, false);
    await page.reload();
    await page.getByText('Geen leveringen. Voeg een adres toe of importeer een CSV-bestand.').waitFor();
    assert.equal(await page.locator('#version-select').inputValue(), 'Nieuw');
    await page.waitForTimeout(2200);
    assert.equal(checkStarted, false);
    assert.equal(checkRequests, 0);
    await page.getByRole('button', { name: 'Voeg adres toe' }).click();
    const editor = page.getByRole('region', { name: 'Levering bewerken' });
    const save = editor.getByRole('button', { name: 'Bewaar details en controleer adres' });
    await editor.getByLabel('Straat').fill('Teststraat');
    await editor.getByLabel('Huisnummer').fill('1');
    await editor.getByLabel('Postcode').fill('1000');
    await editor.getByLabel('Plaats').fill('Teststad');
    await save.click();
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    assert.equal(submitted.inputHash, 'hash');
    assert.deepEqual([submitted.deliveries[0].street, submitted.deliveries[0].product1,
      submitted.deliveries[0].quantity1], ['Teststraat', '', 1]);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('an existing planning requires a product set before address review', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    let selected = false;
    let selection;
    const set = { id: 'set-1', name: 'Leeg', products: [] };
    const snapshot = { ...set, products: ['Brood'] };
    await page.route('https://routing-api.localtest.me/**', route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json',
        ...(status === 204 ? {} : { body: JSON.stringify(body) }) });
      if (request.method() === 'OPTIONS') return reply(204);
      if (path === '/api/product-sets') return reply(200, [set]);
      if (path === '/api/versions') return reply(200, ['Oud']);
      if (path.endsWith('/product-set')) {
        if (request.method() === 'PUT') { selection = request.postDataJSON(); selected = true; }
        return selected ? reply(200, snapshot) : reply(204);
      }
      if (path.endsWith('/deliveries')) return reply(200, { inputHash: 'hash', deliveries: [{
        csvRecordNumber: 2, delivery: { name: '', street: 'Teststraat', houseNumber: '1', postcode: '1000',
          municipality: 'Teststad', product1: 'Brood', quantity1: 2, product2: '', quantity2: 0,
          product3: '', quantity3: 0, product4: '', quantity4: 0 }
      }] });
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/review')) return reply(200, { totalRecords: 1, pendingCount: 1, acceptedCount: 0,
        unresolvedCount: 0, readyForNextStep: false, records: [{ csvRecordNumber: 2,
          address: { street: 'Teststraat', houseNumber: '1', postcode: '1000', municipality: 'Teststad' },
          decision: 'pending', candidates: [], notes: '' }] });
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByRole('heading', { name: 'Kies een productenset voor deze bestaande planning' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Adrescontrole' }).count(), 0);
    const standardStyle = await buttonStyle(page.getByRole('button', { name: 'Beheer routeplanningen' }));
    assert.deepEqual(await buttonStyle(page.getByRole('button', { name: 'Kies productenset' })), standardStyle);
    await page.locator('#existing-product-set').selectOption('set-1');
    await page.getByRole('button', { name: 'Kies productenset' }).click();
    await page.getByText('Brood: 2').waitFor();
    assert.deepEqual(selection, { productSetId: 'set-1', inputHash: 'hash' });
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('an empty planning imports multiple CSVs from address review', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    let submitted;
    let deliveries = [];
    let attempts = 0;
    let checkStarted = false;
    await routeApi(page, route => {
      const request = route.request();
      const url = new URL(request.url());
      const reply = (status, body) => route.fulfill({ status, contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' }, body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return reply(204, {});
      if (url.pathname === '/api/versions' && request.method() === 'GET') return reply(200, []);
      if (url.pathname === '/api/versions/create-empty') return reply(201, { id: 'CSV test' });
      if (url.pathname.endsWith('/deliveries') && request.method() === 'PUT') {
        submitted = request.postDataJSON();
        if (++attempts === 1) return reply(400, { detail: 'Opslaan mislukt.' });
        deliveries = submitted.deliveries;
      }
      if (url.pathname.endsWith('/deliveries')) return reply(200, {
        inputHash: 'hash', deliveries: deliveries.map((delivery, index) => ({ csvRecordNumber: index + 2, delivery }))
      });
      if (url.pathname.endsWith('/review')) return reply(404, {});
      if (url.pathname.endsWith('/address-check') && request.method() === 'POST') {
        checkStarted = true;
        return reply(202, { state: 'running' });
      }
      if (url.pathname.endsWith('/address-check')) return reply(200, { state: checkStarted ? 'running' : 'idle' });
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByLabel('Naam van de routeplanning').fill('CSV test');
    await page.locator('#new-product-set').selectOption('set-1');
    await page.getByRole('button', { name: 'Maak routeplanning' }).click();
    const addCsv = page.getByRole('button', { name: 'Importeer CSV' });
    await addCsv.click();
    const file = page.locator('#planning-csv-file');
    await file.setInputFiles({ name: 'ongeldig.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente\nTeststraat;1;1000') });
    await page.getByText('CSV-record 2 heeft een onjuist aantal kolommen.').waitFor();
    await file.setInputFiles({ name: 'ontbreekt.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente\n;1;1000;Teststad') });
    await page.getByRole('button', { name: 'Voeg 1 leveringen toe' }).click();
    await page.getByText('CSV-record 2 mist een verplicht adresveld.').waitFor();
    await file.setInputFiles({ name: 'ongeldig-aantal.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente;aantal\nTeststraat;1;1000;Teststad;0') });
    await page.getByText('CSV-record 2 heeft ongeldige productgegevens.', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Voeg 1 leveringen toe' }).isDisabled(), true);
    await file.setInputFiles({ name: 'eerste.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente;aantal\nTeststraat;1;1000;Teststad;2') });
    await page.getByRole('button', { name: 'Voeg 1 leveringen toe' }).click();
    await addCsv.click();
    await file.setInputFiles({ name: 'tweede.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente\nAndere straat;2;1000;Teststad') });
    await page.getByRole('button', { name: 'Voeg 1 leveringen toe' }).click();
    await addCsv.click();
    await file.setInputFiles({ name: 'producten.csv', mimeType: 'text/csv',
      buffer: Buffer.from('straat;nr.;postcode;gemeente;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4;product5;aantal5\nExtra straat;3;1000;Teststad;Brood;1;Fruit;2;Pakket;3;Brood;4;Onbekend;5') });
    const importButton = page.getByRole('button', { name: 'Voeg 1 leveringen toe' });
    assert.equal(await importButton.isDisabled(), true);
    await page.getByLabel('Koppel "Onbekend" aan een product uit de set').selectOption('Brood');
    await importButton.click();
    await page.getByRole('button', { name: 'Bewaar wijzigingen en controleer adressen' }).click();
    await page.getByText('Opslaan mislukt.').waitFor();
    assert.equal(await page.getByText('3 leveringen', { exact: true }).isVisible(), true);
    await page.getByRole('button', { name: 'Bewaar wijzigingen en controleer adressen' }).click();
    await page.getByText('Automatische adrescontrole loopt...').waitFor();
    const rows = submitted.deliveries;
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.slice(0, 2).map(row => [row.street, row.product1, row.quantity1]),
      [['Teststraat', 'Pakket', 2], ['Andere straat', '', 1]]);
    assert.deepEqual(rows[2].products[4], { product: 'Brood', quantity: 5 });
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('an interrupted address check restarts for a stale input report', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    let started = false;
    await routeApi(page, route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type' };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (path === '/api/versions') return reply(200, ['Voorbeeld']);
      if (path.endsWith('/deliveries')) return reply(200, { inputHash: 'hash', deliveries: [{
        csvRecordNumber: 2, delivery: { name: 'Bewoner', street: 'Teststraat', houseNumber: '1',
          postcode: '1000', municipality: 'Teststad', product1: '', quantity1: 1 }
      }] });
      if (path.endsWith('/address-check') && request.method() === 'POST') {
        started = true;
        return reply(202, { state: 'running' });
      }
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/review') && !started)
        return reply(409, { detail: 'The input CSV changed. Run the address checker again before reviewing addresses.' });
      if (path.endsWith('/review')) return reply(200, { totalRecords: 1, acceptedCount: 0, pendingCount: 1,
        unresolvedCount: 0, readyForNextStep: false, records: [{ csvRecordNumber: 2, decision: 'pending',
          address: { street: 'Teststraat', houseNumber: '1', postcode: '1000', municipality: 'Teststad' },
          candidates: [], notes: '' }] });
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByText('Teststraat, 1, 1000, Teststad').first().waitFor({ timeout: 10000 });
    assert.equal(started, true);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('address details can be edited, added and removed in the review pane', async () => {
  await new Promise(resolve => server.listen(18090, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const makeDelivery = (street, product) => ({
      name: 'Bewoner', street, houseNumber: '1', postcode: '1000', municipality: 'Teststad',
      product1: product, quantity1: 2, product2: '', quantity2: 0,
      product3: '', quantity3: 0, product4: '', quantity4: 0
    });
    let deliveries = [makeDelivery('Teststraat', 'Brood'), makeDelivery('Andere straat', 'Fruit')];
    let failed = false;
    let checkStarts = 0;
    const submitted = [];
    const deliveryResponse = () => ({
      inputHash: 'hash',
      deliveries: deliveries.map((delivery, index) => ({ csvRecordNumber: index + 2, delivery }))
    });
    const review = () => ({
      totalRecords: deliveries.length, acceptedCount: 0, pendingCount: deliveries.length,
      unresolvedCount: 0, readyForNextStep: false,
      records: deliveries.map((delivery, index) => ({
        csvRecordNumber: index + 2,
        address: { street: delivery.street, houseNumber: delivery.houseNumber,
          postcode: delivery.postcode, municipality: delivery.municipality },
        decision: 'pending', selectedCandidateId: null, latitude: null, longitude: null,
        candidates: [], geocodingStatus: 'needs_review', geocodingReason: '', notes: '', reviewedAtUtc: null
      }))
    });
    await routeApi(page, route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
        'access-control-allow-headers': 'content-type' };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (path === '/api/versions') return reply(200, ['Voorbeeld']);
      if (path.endsWith('/deliveries') && request.method() === 'GET') return reply(200, deliveryResponse());
      if (path.endsWith('/deliveries') && request.method() === 'PUT') {
        submitted.push(request.postDataJSON());
        if (!failed) { failed = true; return reply(400, { detail: 'Controleer de levering.' }); }
        deliveries = submitted.at(-1).deliveries;
        return reply(200, deliveryResponse());
      }
      if (path.endsWith('/address-check') && request.method() === 'POST') {
        checkStarts++;
        return reply(202, { state: 'running' });
      }
      if (path.endsWith('/address-check')) return reply(200, { state: 'completed' });
      if (path.endsWith('/review')) return reply(200, review());
      return reply(404, {});
    });
    await page.goto('http://127.0.0.1:18090/');
    await page.getByText('Brood: 2').waitFor();
    assert.equal(await page.locator('.delivery-table').count(), 0);
    await page.getByRole('button', { name: 'Adres controleren' }).click();
    assert.equal(await page.getByRole('heading', { name: 'Kies de juiste locatie' }).count(), 0);
    await page.getByRole('button', { name: 'Adres controleren' }).click();
    assert.equal(await page.getByRole('heading', { name: 'Kies de juiste locatie' }).isVisible(), true);
    await page.getByRole('button', { name: 'Details aanpassen' }).click();
    const editor = page.getByRole('region', { name: 'Levering bewerken' });
    assert.equal(await editor.getByLabel('Straat').inputValue(), 'Teststraat');
    await editor.getByLabel('Straat').fill('Niet bewaren');
    await editor.getByRole('button', { name: 'Annuleren' }).click();
    assert.equal(submitted.length, 0);
    await page.getByRole('button', { name: 'Details aanpassen' }).click();
    assert.equal(await editor.getByLabel('Straat').inputValue(), 'Teststraat');
    await editor.getByLabel('Straat').fill('Nieuwe straat');
    assert.equal(await page.locator('#version-select').isDisabled(), true);
    await editor.getByRole('button', { name: 'Bewaar details en controleer adres' }).click();
    await page.getByText('Controleer de levering.').waitFor();
    assert.equal(await editor.getByLabel('Straat').inputValue(), 'Nieuwe straat');
    assert.equal(checkStarts, 0);
    await editor.getByRole('button', { name: 'Bewaar details en controleer adres' }).click();
    await page.getByText('Nieuwe straat, 1, 1000, Teststad').first().waitFor({ timeout: 10000 });
    assert.equal(submitted[1].deliveries[0].street, 'Nieuwe straat');
    assert.deepEqual(submitted[1].deliveries.map(delivery => delivery.csvRecordNumber), [2, 3]);
    assert.equal(submitted[1].deliveries[1].product1, 'Fruit');

    await page.getByRole('button', { name: 'Voeg adres toe' }).click();
    await editor.getByLabel('Straat').fill('Derde straat');
    await editor.getByLabel('Huisnummer').fill('3');
    await editor.getByLabel('Postcode').fill('1000');
    await editor.getByLabel('Plaats').fill('Teststad');
    assert.equal(await editor.getByLabel('Brood').inputValue(), '0');
    await editor.getByRole('button', { name: 'Bewaar details en controleer adres' }).click();
    await page.locator('.record-row').filter({ hasText: 'Derde straat' }).waitFor({ timeout: 10000 });
    assert.equal(submitted[2].deliveries.length, 3);
    assert.equal(submitted[2].deliveries[2].product1, '');
    assert.equal(submitted[2].deliveries[2].quantity1, 1);
    assert.equal(submitted[2].deliveries[2].csvRecordNumber, undefined);

    await page.locator('.record-row').filter({ hasText: 'Derde straat' }).click();
    await page.getByRole('button', { name: 'Verwijder adres' }).click();
    await page.getByRole('button', { name: 'Definitief verwijderen' }).click();
    await page.locator('.record-row').filter({ hasText: 'Andere straat' }).waitFor({ timeout: 10000 });
    assert.equal(submitted[3].deliveries.length, 2);
    assert.deepEqual(submitted[3].deliveries.map(delivery => delivery.csvRecordNumber), [2, 3]);
    assert.equal(checkStarts, 3);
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
    await routeApi(page, route => {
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
    await routeApi(page, route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const headers = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      const reply = (status, body) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (path === '/api/versions') return reply(200, ['Existing', 'Retry', 'Busy', 'Conflict', 'Unavailable', 'Failed']);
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
    await routeApi(page, async route => {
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
    await routeApi(page, async route => {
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
    await routeApi(page, async route => {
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
    await routeApi(page, async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const reply = (status, body) => route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '/api/versions') return reply(200, Object.keys(store));
      const version = path.split('/')[3];
      const data = store[version];
      if (!data) return reply(404, {});
      if (path.endsWith('/deliveries')) return reply(200, {
        inputHash: 'hash', deliveries: records.map(record => ({ csvRecordNumber: record.csvRecordNumber, delivery: {} }))
      });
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
    await page.getByLabel('Capaciteit per chauffeur (leveringen per rit)').waitFor();
    assert.equal(store.nieuwplan.settings.nmbDrivers, '2');
    await page.reload();
    await page.locator('#version-select').selectOption('nieuwplan');
    await page.getByRole('button', { name: 'Ga naar Routeplanning' }).click();
    await page.getByRole('heading', { name: 'Routeplanning instellen' }).waitFor();
    assert.equal(await page.getByText('Testdepot', { exact: true }).isVisible(), true);
    await next.click();
    assert.equal(await page.getByLabel('Aantal chauffeurs', { exact: true }).inputValue(), '2');
    await next.click();
    const capacity = page.getByLabel('Capaciteit per chauffeur (leveringen per rit)');
    await capacity.fill('0');
    assert.equal(await next.isDisabled(), true);
    await capacity.fill('35');
    await next.click();
    await page.getByText("'Capacity' kon niet worden opgeslagen.").waitFor();
    assert.equal(await capacity.isVisible(), true);
    await next.click();
    const reload = page.getByLabel('Laadtijd depot (seconden)', { exact: true });
    await reload.waitFor();
    assert.equal(await reload.inputValue(), '600');
    await page.getByRole('button', { name: 'Vorige', exact: true }).click();
    assert.equal(await capacity.inputValue(), '35');
    await next.click();
    await reload.waitFor();
    assert.equal(await page.getByLabel('Maximaal tijdsverschil (minuten)').count(), 0);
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
    assert.equal(await page.getByLabel('Leveringen per rit', { exact: true }).inputValue(), '35');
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
    await routeApi(page, route => {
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
