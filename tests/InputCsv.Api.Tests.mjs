import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

const baseUrl = 'http://127.0.0.1:8080';
const header = 'naam;straat;huisnummer;postcode;plaats;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4';
const legacyHeader = 'rit;naam;straat;nr.;postcode;gemeente;aantal;bellen;Opmerking;opmerking;klas';
const csvField = value => /[;"\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
const csv = `${header}\r\n${['Test', 'Straat; deel', '12', '8500', 'Teststad', 'Brood', '1',
  'Fruit', '2', '', '0', '', '0'].map(csvField).join(';')}\r\n`;
let firstVersion;
let secondVersion;
let brokerState = 'idle';
let brokerPhase = null;
let brokerRunId = null;
let photonReady = true;
let startCount = 0;
let geometryState = 'idle';
let geometryStartCount = 0;
let geometryStatusAvailable = true;
let geometryStatusGate = null;
let geometryStatusEntered = null;
let geometryVersion;
let matrixState = 'idle';
let matrixInput;
let routeState = 'idle';
let routeInput;
let geometryAvailable = true;
let pdfVersion;
let pdfState = 'idle';
let routeMapState = 'idle';
let routeMapVersion;
async function writeVersionFile(version, name, data) {
  const directory = `/source/${version}`;
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/${name}`, data);
}
const readVersionFile = (version, name) => readFile(`/source/${version}/${name}`);
const services = createServer(async (request, response) => {
  if (request.url === '/photon') {
    response.writeHead(photonReady ? 200 : 503);
    return response.end();
  }
  response.setHeader('content-type', 'application/json');
  if (request.url.startsWith('/?q=')) {
    const feature = (id, street) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [3, 50] },
      properties: { osm_type: 'N', osm_id: id, street, housenumber: '1', postcode: '8500', city: 'Teststad', countrycode: 'BE' }
    });
    return response.end(JSON.stringify({ features: [feature(2, 'Nieuw'), feature(1, 'Bestaand'), feature(2, 'Nieuw')] }));
  }
  if (request.url.startsWith('/matrix/status/')) return response.end(JSON.stringify({ state: matrixState }));
  if (request.url === '/matrix/start') {
    if (matrixState === 'running') {
      response.writeHead(409);
      return response.end('{}');
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    matrixInput = JSON.parse(body);
    matrixState = 'running';
    response.writeHead(202);
    return response.end(JSON.stringify({ state: matrixState }));
  }
  if (request.url.startsWith('/route/status/')) return response.end(JSON.stringify({ state: routeState }));
  if (request.url.startsWith('/route/geometry/')) {
    if (!geometryAvailable) { response.writeHead(503); return response.end('{}'); }
    return response.end(JSON.stringify({ type: 'FeatureCollection', features: [] }));
  }
  if (request.url === '/route/start') {
    if (routeState === 'running') {
      response.writeHead(409);
      return response.end('{}');
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    routeInput = JSON.parse(body);
    routeState = 'running';
    response.writeHead(202);
    return response.end(JSON.stringify({ state: routeState }));
  }
  if (request.url.startsWith('/pdf/status/')) return response.end(JSON.stringify({ state: pdfState }));
  if (request.url === '/pdf/start') {
    if (!request.headers['content-length']) {
      response.writeHead(411);
      return response.end(JSON.stringify({ message: 'Content-Length required' }));
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    pdfVersion = JSON.parse(body).version;
    response.writeHead(202);
    return response.end(JSON.stringify({ state: 'running' }));
  }
  if (request.url.startsWith('/geometry/status/')) {
    if (!geometryStatusAvailable) { response.writeHead(503); return response.end('{}'); }
    if (geometryStatusGate) {
      geometryStatusEntered?.();
      await geometryStatusGate;
    }
    return response.end(JSON.stringify({ state: geometryState }));
  }
  if (request.url.startsWith('/geometry/start/')) {
    if (geometryState === 'running') {
      response.writeHead(409);
      return response.end('{}');
    }
    geometryStartCount++;
    geometryState = 'running';
    response.writeHead(202);
    return response.end(JSON.stringify({ state: geometryState }));
  }
  if (request.url.startsWith('/route-maps/status/')) return response.end(JSON.stringify({ state: routeMapState }));
  if (request.url.startsWith('/route-maps/start/')) {
    if (routeMapState === 'running') {
      response.writeHead(409);
      return response.end('{}');
    }
    routeMapVersion = request.url.slice('/route-maps/start/'.length);
    routeMapState = 'running';
    response.writeHead(202);
    return response.end(JSON.stringify({ state: routeMapState }));
  }
  if (request.url.startsWith('/status/')) return response.end(JSON.stringify({ state: brokerState, phase: brokerPhase, runId: brokerRunId }));
  if (request.url.startsWith('/start/')) {
    if (brokerState === 'running') {
      response.writeHead(409);
      return response.end('{}');
    }
    startCount++;
    brokerState = 'running';
    response.writeHead(202);
    return response.end(JSON.stringify({ state: brokerState }));
  }
  response.writeHead(404);
  response.end();
});

before(async () => { await new Promise(resolve => services.listen(8181, '127.0.0.1', resolve)); });
after(async () => { await new Promise(resolve => services.close(resolve)); });

let uploadNumber = 0;
async function upload(body, type = 'text/csv', name = `test-${String(++uploadNumber).padStart(4, '0')}`) {
  return fetch(`${baseUrl}/api/versions?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': type }, body });
}

test('CSV upload creates distinct named versions and rejects invalid input', async () => {
  const first = await upload(csv);
  assert.equal(first.status, 201);
  firstVersion = (await first.json()).id;
  assert.match(firstVersion, /^test-[0-9]+$/);
  assert.equal(first.headers.get('location'), `/api/versions/${firstVersion}`);
  assert.deepEqual(await (await fetch(`${baseUrl}/api/versions/${firstVersion}`)).json(), { id: firstVersion });
  assert.equal(await readFile(`/input/ritten-${firstVersion}.csv`, 'utf8'), csv);
  const second = await upload(csv);
  secondVersion = (await second.json()).id;
  assert.notEqual(firstVersion, secondVersion);
  await writeFile('/input/ritten.csv', csv);
  await writeFile('/input/ritten-ongeldig!.csv', csv);
  const versions = await (await fetch(`${baseUrl}/api/versions`)).json();
  assert.ok(versions.includes('legacy'));
  assert.ok(!versions.includes('ongeldig!'));
  assert.deepEqual((await (await fetch(`${baseUrl}/api/versions`)).json()).slice(0, 2), [secondVersion, firstVersion]);
  assert.equal((await upload('wrong;header\nfoo;bar')).status, 400);
  assert.equal((await upload(`${header}\nTest;Street`)).status, 400);
  assert.equal((await upload(`${header}\nTest;Street;;8500;Teststad;Brood;1;;;;;;`)).status, 400);
  for (const invalid of ['-1', '+1', '1.5', '1e1', 'onbekend', '2147483648', '\uFEFF2']) {
    const response = await upload(`${header}\nTest;Street;1;8500;Teststad;Brood;${invalid};;;;;;`);
    assert.equal(response.status, 400);
    assert.match((await response.json()).detail, /CSV-record 2.*productaantal/);
  }
  assert.equal((await upload(`${header}\nTest;Street;1;8500;Teststad;Brood;2147483647;;;;;;`)).status, 201);
  assert.equal((await upload(`${header}\nTest;Street;1;8500;Teststad;Brood;\u00852\u0085;;;;;;`)).status, 201);
  assert.equal((await upload(`${header}\nTest;Street;1;8500;Teststad;;2;;;;;;`)).status, 400);
  const noProducts = await upload(`${header}\nTest;Street;1;8500;Teststad;;;;;;;;`);
  assert.equal(noProducts.status, 201);
  assert.equal(await readFile(`/input/ritten-${(await noProducts.json()).id}.csv`, 'utf8'),
    `${header}\r\nTest;Street;1;8500;Teststad;;1;;0;;0;;0\r\n`);
  assert.equal((await upload(`${header}\nTest;Street;1;8500;Teststad;;1;;1;;;;`)).status, 400);
  assert.equal((await upload(`${header}\nTest;Street;1;8500;Teststad;;1;Brood;0;;;;`)).status, 400);
  const legacy = await upload(`${legacyHeader}\r\nRit A;Oude naam;Oude straat;7;8500;Teststad;3;ja;Verwijderen;verwijderen;Klas`);
  assert.equal(legacy.status, 201);
  const legacyVersion = (await legacy.json()).id;
  assert.equal(await readFile(`/input/ritten-${legacyVersion}.csv`, 'utf8'),
    `${header}\r\nOude naam;Oude straat;7;8500;Teststad;Pakket;3;;0;;0;;0\r\n`);
  assert.equal((await upload(csv, 'application/json')).status, 415);
  assert.equal(await readFile(`/input/ritten-${firstVersion}.csv`, 'utf8'), csv);
});

test('named versions reject unsafe or conflicting names and preserve existing versions', async () => {
  const name = 'School feest 2027';
  const created = await upload(csv, 'text/csv', name);
  assert.equal(created.status, 201);
  assert.equal((await created.json()).id, name);
  assert.equal(created.headers.get('location'), `/api/versions/${encodeURIComponent(name)}`);
  assert.equal(await readFile(`/input/ritten-${name}.csv`, 'utf8'), csv);
  assert.ok((await (await fetch(`${baseUrl}/api/versions`)).json()).includes(name));
  assert.equal((await fetch(`${baseUrl}/api/versions/${encodeURIComponent(name)}`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/versions/${encodeURIComponent(name.toUpperCase())}`)).status, 404);
  const timestampVersion = '20261117T1234561234567Z';
  await writeFile(`/input/ritten-${timestampVersion}.csv`, csv);
  assert.equal((await fetch(`${baseUrl}/api/versions/${timestampVersion}`)).status, 200);
  assert.ok((await (await fetch(`${baseUrl}/api/versions`)).json()).includes(timestampVersion));
  const settings = await fetch(`${baseUrl}/api/versions/${encodeURIComponent(name)}/settings/nmbDrivers`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: '1' })
  });
  assert.equal(settings.status, 200);
  assert.equal(JSON.parse(await readVersionFile(name, 'settings.json')).Settings.nmbDrivers, '1');
  assert.equal((await upload(csv, 'text/csv', name.toUpperCase())).status, 409);
  for (const invalid of ['', '../test', 'test/name', 'test\\name', 'test.', ' test', 'test ', 'a\n',
    'new', 'Legacy', 'CON', 'lPt9', 'é', 'a'.repeat(65)]) {
    assert.equal((await upload(csv, 'text/csv', invalid)).status, 400, invalid);
  }
  await mkdir('/source/Bewaarde uitvoer');
  assert.equal((await upload(csv, 'text/csv', 'bewaarde uitvoer')).status, 409);
  await writeFile('/review/address-review-Oude review.json', '{}');
  assert.equal((await upload(csv, 'text/csv', 'oude review')).status, 409);
  const concurrent = await Promise.all([upload(csv, 'text/csv', 'Gelijktijdig'), upload(csv, 'text/csv', 'gelijktijdig')]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);
  assert.equal(await readFile(`/input/ritten-${name}.csv`, 'utf8'), csv);
});

test('a planning can be created with a name and product set and filled later', async () => {
  const headers = { 'content-type': 'application/json' };
  const set = await (await fetch(`${baseUrl}/api/product-sets`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Leeg', products: [] })
  })).json();
  const create = (name, extraHeaders = {}) => fetch(`${baseUrl}/api/versions/create-empty`, {
    method: 'POST', headers: { ...headers, ...extraHeaders }, body: JSON.stringify({ name, productSetId: set.id })
  });
  assert.equal((await create('../ongeldig')).status, 400);
  assert.equal((await create('Verboden', { origin: 'https://elders.example' })).status, 403);
  const created = await create('Lege planning');
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('location'), '/api/versions/Lege%20planning');
  assert.deepEqual(await created.json(), { id: 'Lege planning' });
  assert.equal((await create('lege planning')).status, 409);
  assert.equal((await upload(header + '\r\n')).status, 400);

  const root = `${baseUrl}/api/versions/Lege%20planning`;
  assert.ok((await (await fetch(`${baseUrl}/api/versions`)).json()).includes('Lege planning'));
  const empty = await (await fetch(`${root}/deliveries`)).json();
  assert.deepEqual(empty.deliveries, []);
  assert.equal(empty.inputHash, createHash('sha256').update(header + '\r\n').digest('hex').toUpperCase());
  assert.deepEqual(await (await fetch(`${root}/summary`)).json(),
    { id: 'Lege planning', deliveries: 0, hasReview: false, accepted: null, pending: null, unresolved: null });
  const startsBefore = startCount;
  assert.equal((await fetch(`${root}/address-check`, { method: 'POST', headers, body: '{}' })).status, 409);
  assert.equal(startCount, startsBefore);
  const delivery = { street: 'Teststraat', houseNumber: '1', postcode: '8500', municipality: 'Teststad',
    product1: '', quantity1: 1, product2: '', quantity2: 0, product3: '', quantity3: 0, product4: '', quantity4: 0 };
  const updated = await fetch(`${root}/deliveries`, {
    method: 'PUT', headers, body: JSON.stringify({ inputHash: empty.inputHash, deliveries: [delivery] })
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).deliveries.length, 1);
  assert.equal((await fetch(`${root}/address-check`, { method: 'POST', headers, body: '{}' })).status, 202);
  brokerState = 'idle';
  startCount = startsBefore;
});

test('product sets are snapshots, and extended CSV products survive editing', async () => {
  const headers = { 'content-type': 'application/json' };
  const setsUrl = `${baseUrl}/api/product-sets`;
  const call = (url, method, body) => fetch(url, { method, headers, body: JSON.stringify(body) });
  const created = await call(setsUrl, 'POST', { name: 'Ontbijt', products: ['Brood', 'Fruit', 'Kaas', 'Melk', 'Confituur'] });
  assert.equal(created.status, 201);
  const set = await created.json();
  assert.equal((await call(setsUrl, 'POST', { name: 'Dubbel', products: ['Brood', 'brood'] })).status, 400);
  assert.equal((await call(`${baseUrl}/api/versions/create-empty`, 'POST', { name: 'Zonder set' })).status, 400);
  const versionResponse = await call(`${baseUrl}/api/versions/create-empty`, 'POST', { name: 'Met set', productSetId: set.id });
  assert.equal(versionResponse.status, 201);
  const root = `${baseUrl}/api/versions/${encodeURIComponent((await versionResponse.json()).id)}`;
  assert.equal((await call(`${setsUrl}/${set.id}`, 'PUT', { name: 'Nieuwe naam', products: [] })).status, 200);
  assert.deepEqual((await (await fetch(`${root}/product-set`)).json()).products, set.products);
  const initial = await (await fetch(`${root}/deliveries`)).json();
  const products = set.products.map((product, index) => ({ product, quantity: index + 1 }));
  const delivery = { name: 'Test', street: 'Straat', houseNumber: '1', postcode: '8500', municipality: 'Test',
    product1: 'Brood', quantity1: 1, product2: 'Fruit', quantity2: 2,
    product3: 'Kaas', quantity3: 3, product4: 'Melk', quantity4: 4, products };
  const saved = await call(`${root}/deliveries`, 'PUT', { inputHash: initial.inputHash, deliveries: [delivery] });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.deepEqual(result.deliveries[0].delivery.products, products);
  assert.equal((await call(`${root}/deliveries`, 'PUT', { inputHash: result.inputHash,
    deliveries: [{ ...delivery, products: null }] })).status, 400);
  assert.equal((await call(`${root}/deliveries`, 'PUT', { inputHash: result.inputHash,
    deliveries: [{ ...delivery, products: [...products, { product: 'Onbekend', quantity: 1 }] }] })).status, 400);

  const old = await upload(csv, 'text/csv', 'Oude planning');
  const oldRoot = `${baseUrl}/api/versions/${encodeURIComponent((await old.json()).id)}`;
  const oldData = await (await fetch(`${oldRoot}/deliveries`)).json();
  assert.equal((await fetch(`${oldRoot}/product-set`)).status, 204);
  assert.equal((await call(`${oldRoot}/product-set`, 'PUT', { productSetId: set.id, inputHash: 'oud' })).status, 409);
  const selected = await call(`${oldRoot}/product-set`, 'PUT', { productSetId: set.id, inputHash: oldData.inputHash });
  assert.equal(selected.status, 200);
  assert.deepEqual((await selected.json()).products, ['Brood', 'Fruit']);
  assert.equal((await call(`${oldRoot}/product-set`, 'PUT', { productSetId: set.id, inputHash: oldData.inputHash })).status, 409);
  assert.equal((await fetch(`${setsUrl}/${set.id}`, { method: 'DELETE', headers, body: '{}' })).status, 204);
  assert.deepEqual((await (await fetch(`${root}/product-set`)).json()).products, set.products);
  const extendedCsv = `${header};product5;aantal5\r\nTest;Straat;1;8500;Teststad;Brood;1;Fruit;2;Kaas;3;Melk;4;Extra;5\r\n`;
  const uploaded = await upload(extendedCsv, 'text/csv', 'Meer producten');
  assert.equal(uploaded.status, 201);
  const uploadedId = (await uploaded.json()).id;
  const uploadedData = await (await fetch(`${baseUrl}/api/versions/${encodeURIComponent(uploadedId)}/deliveries`)).json();
  assert.deepEqual(uploadedData.deliveries[0].delivery.products[4], { product: 'Extra', quantity: 5 });
});

test('deliveries can be read and safely replaced without accepting stale or active input', async () => {
  const version = (await (await upload(csv, 'text/csv', 'Leveringen aanpassen')).json()).id;
  const url = `${baseUrl}/api/versions/${encodeURIComponent(version)}/deliveries`;
  const headers = { 'content-type': 'application/json' };
  const initial = await (await fetch(url)).json();
  assert.equal(initial.deliveries.length, 1);
  assert.equal(initial.deliveries[0].csvRecordNumber, 2);
  assert.equal(initial.deliveries[0].delivery.product1, 'Brood');
  assert.equal(initial.deliveries[0].delivery.quantity2, 2);

  await writeVersionFile(version, 'address-check.json', JSON.stringify({
    inputSha256: initial.inputHash,
    totalRecords: 1,
    results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [] }],
  }));
  const updatedDelivery = {
    ...initial.deliveries[0].delivery,
    name: 'Nieuwe "naam"',
    street: 'Nieuwe straat',
    houseNumber: '4B',
    product1: 'Brood; extra',
    quantity1: 3,
    product2: 'Fruit "vers"',
    quantity2: 4,
    product3: '',
    quantity3: 0,
    product4: '',
    quantity4: 0,
  };
  const update = body => fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
  const updated = await update({ inputHash: initial.inputHash, deliveries: [updatedDelivery] });
  assert.equal(updated.status, 200);
  const saved = await readFile(`/input/ritten-${version}.csv`);
  assert.equal(saved.toString().split('\r\n')[1],
    '"Nieuwe ""naam""";Nieuwe straat;4B;8500;Teststad;"Brood; extra";3;"Fruit ""vers""";4;;0;;0');
  const updatedResponse = await updated.json();
  assert.equal(updatedResponse.inputHash, createHash('sha256').update(saved).digest('hex').toUpperCase());
  assert.equal((await fetch(`${baseUrl}/api/versions/${version}/review`)).status, 409);

  const stale = await update({ inputHash: initial.inputHash, deliveries: [initial.deliveries[0].delivery] });
  assert.equal(stale.status, 409);
  assert.equal(await readFile(`/input/ritten-${version}.csv`, 'utf8'), saved.toString());
  assert.equal((await update({ inputHash: updatedResponse.inputHash, deliveries: [{ ...updatedDelivery, quantity1: -1 }] })).status, 400);
  assert.equal((await update({ inputHash: updatedResponse.inputHash, deliveries: [{ ...updatedDelivery, street: ' ' }] })).status, 400);
  assert.equal((await update({ inputHash: updatedResponse.inputHash, deliveries: [{ ...updatedDelivery, product1: '', quantity1: 2 }] })).status, 400);

  matrixState = 'running';
  const active = await update({ inputHash: updatedResponse.inputHash, deliveries: [updatedDelivery] });
  assert.equal(active.status, 409);
  matrixState = 'idle';
  assert.equal((await fetch(url, { method: 'PUT', headers: { ...headers, origin: 'https://elders.example' },
    body: JSON.stringify({ inputHash: updatedResponse.inputHash, deliveries: [updatedDelivery] }) })).status, 403);
  const withoutProduct = await update({ inputHash: updatedResponse.inputHash, deliveries: [
    { ...updatedDelivery, product1: '', quantity1: 0, product2: '', quantity2: 0 }
  ] });
  assert.equal(withoutProduct.status, 200);
  const normalized = (await withoutProduct.json()).deliveries[0].delivery;
  assert.equal(normalized.product1, '');
  assert.equal(normalized.quantity1, 1);
});

test('changed addresses are unchecked while unchanged moved reviews survive', async () => {
  const secondRow = ['Tweede', 'Andere straat', '2', '8500', 'Teststad', '', '1', '', '0', '', '0', '', '0'].join(';');
  const version = (await (await upload(`${csv}${secondRow}\r\n`)).json()).id;
  const root = `${baseUrl}/api/versions/${version}`;
  const initial = await (await fetch(`${root}/deliveries`)).json();
  const addresses = initial.deliveries.map(({ delivery: d }) => ({
    street: d.street, houseNumber: d.houseNumber, postcode: d.postcode, municipality: d.municipality
  }));
  const report = {
    inputSha256: initial.inputHash, totalRecords: 2,
    results: addresses.map((address, index) => ({ csvRecordNumber: index + 2, address, status: 'needs_review', candidates: [] }))
  };
  await writeVersionFile(version, 'address-check.json', JSON.stringify(report));
  assert.equal((await fetch(`${root}/review`)).status, 200);
  const decide = await fetch(`${root}/review/3`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'unresolved', notes: 'Nog na te kijken' })
  });
  assert.equal(decide.status, 200);
  const headers = { 'content-type': 'application/json' };
  const moved = { ...initial.deliveries[1].delivery, csvRecordNumber: 3, name: 'Nieuwe naam' };
  const changed = { ...initial.deliveries[0].delivery, csvRecordNumber: 2, street: 'Andere straat' };
  const response = await fetch(`${root}/deliveries`, {
    method: 'PUT', headers, body: JSON.stringify({ inputHash: initial.inputHash, deliveries: [moved, changed] })
  });
  assert.equal(response.status, 200);
  let saved = await response.json();
  let reuse = JSON.parse(await readVersionFile(version, 'address-check-reuse.json'));
  assert.equal(reuse.inputSha256, saved.inputHash);
  assert.deepEqual(reuse.records, { 2: 3 });
  assert.equal((await fetch(`${root}/review`)).status, 409);

  const secondSave = await fetch(`${root}/deliveries`, {
    method: 'PUT', headers, body: JSON.stringify({ inputHash: saved.inputHash, deliveries: [
      { ...saved.deliveries[0].delivery, csvRecordNumber: 2 },
      { ...saved.deliveries[1].delivery, csvRecordNumber: 3, street: addresses[0].street }
    ] })
  });
  assert.equal(secondSave.status, 200);
  saved = await secondSave.json();
  reuse = JSON.parse(await readVersionFile(version, 'address-check-reuse.json'));
  assert.deepEqual(reuse.records, { 2: 3 });

  const changedReport = {
    inputSha256: saved.inputHash, totalRecords: 2, previousReviewFingerprint: reuse.previousReviewFingerprint,
    results: [
      { ...report.results[1], csvRecordNumber: 2, previousCsvRecordNumber: 3 },
      { csvRecordNumber: 3, address: addresses[0], status: 'needs_review', candidates: [] }
    ]
  };
  await writeVersionFile(version, 'address-check.json', JSON.stringify(changedReport));
  assert.equal((await fetch(`${root}/address-check`, { method: 'POST', headers, body: '{}' })).status, 202);
  brokerState = 'idle';
  startCount--;
  const review = await (await fetch(`${root}/review`)).json();
  assert.equal(review.records[0].decision, 'unresolved');
  assert.equal(review.records[0].notes, 'Nog na te kijken');
  assert.equal(review.records[1].decision, 'pending');

  const duplicate = await fetch(`${root}/deliveries`, {
    method: 'PUT', headers, body: JSON.stringify({ inputHash: saved.inputHash, deliveries: [moved, moved] })
  });
  assert.equal(duplicate.status, 400);
});

test('settings and start location can be saved before any output exists', async () => {
  const headers = { 'content-type': 'application/json' };
  for (const first of ['setting', 'location']) {
    const version = (await (await upload(csv)).json()).id;
    const root = `${baseUrl}/api/versions/${version}`;
    const setting = () => fetch(`${root}/settings/nmbDrivers`, {
      method: 'PUT', headers, body: JSON.stringify({ value: '2' })
    });
    const location = () => fetch(`${root}/start-location`, {
      method: 'PUT', headers, body: JSON.stringify({ label: 'Depot', latitude: 50, longitude: 3 })
    });
    const operations = first === 'setting' ? [setting, location] : [location, setting];
    for (const operation of operations) assert.equal((await operation()).status, 200);
    const saved = await (await fetch(`${root}/settings`)).json();
    assert.equal(saved.settings.nmbDrivers, '2');
    assert.equal(saved.startLocation.label, 'Depot');
    assert.equal(saved.startLocation.latitude, 50);
    assert.equal(saved.startLocation.longitude, 3);
    assert.equal(JSON.parse(await readVersionFile(version, 'settings.json')).Settings.nmbDrivers, '2');
  }
});

test('reviews remain isolated and reject reports for different input', async () => {
  const report = {
    createdAtUtc: '2026-01-01T00:00:00Z',
    inputSha256: createHash('sha256').update(csv).digest('hex'),
    totalRecords: 1,
    results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [] }],
  };
  await writeVersionFile(firstVersion, 'address-check.json', JSON.stringify(report));
  await writeVersionFile(secondVersion, 'address-check.json', JSON.stringify(report));
  assert.equal((await fetch(`${baseUrl}/api/versions/${firstVersion}/review`)).status, 200);
  const updated = await fetch(`${baseUrl}/api/versions/${firstVersion}/review/2`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'unresolved', notes: 'Test' }),
  });
  assert.equal(updated.status, 200);
  const other = await (await fetch(`${baseUrl}/api/versions/${secondVersion}/review`)).json();
  assert.equal(other.records[0].decision, 'pending');
  report.inputSha256 = 'BAD';
  await writeVersionFile(firstVersion, 'address-check.json', JSON.stringify(report));
  const response = await fetch(`${baseUrl}/api/versions/${firstVersion}/review`);
  assert.equal(response.status, 409);
  assert.equal((await fetch(`${baseUrl}/api/versions/not-a-version/review`)).status, 404);
});

test('manual search returns distinct result IDs including existing candidates', async () => {
  const version = (await (await upload(csv)).json()).id;
  await writeVersionFile(version, 'address-check.json', JSON.stringify({
    createdAtUtc: '2026-01-01T00:00:00Z',
    inputSha256: createHash('sha256').update(csv).digest('hex'),
    totalRecords: 1,
    results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [
      { candidateId: 'n/1', geometryIsValid: true, latitude: 50, longitude: 3 }
    ] }]
  }));
  const url = `${baseUrl}/api/versions/${version}/review/2/search`;
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'Teststraat' }) };
  const response = await fetch(url, request);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.resultsReturned, 3);
  assert.equal(result.newCandidatesAdded, 1);
  assert.deepEqual(result.candidateIds, ['N/2', 'N/1']);
  assert.deepEqual(result.review.records[0].candidates.map(candidate => candidate.candidateId), ['n/1', 'N/2']);
  assert.equal(result.review.records[0].candidates[1].discoveryMethod, 'manual_search');
  const repeated = await (await fetch(url, request)).json();
  assert.equal(repeated.newCandidatesAdded, 0);
  assert.deepEqual(repeated.candidateIds, ['N/2', 'N/1']);
});

test('manual entry is geocoded, saved as CSV and keeps the chosen location after the address check', async () => {
  const headers = { 'content-type': 'application/json' };
  const post = (path, body, extra = {}) => fetch(`${baseUrl}${path}`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const search = await post('/api/geocode/search', { query: 'Nieuw 1, 8500 Teststad' });
  assert.equal(search.status, 200);
  const location = (await search.json())[0];
  assert.equal(location.street, 'Nieuw');
  assert.equal((await post('/api/geocode/search', { query: 'ab' })).status, 400);
  assert.equal((await post('/api/geocode/search', { query: 'Teststraat' }, { origin: 'https://elders.example' })).status, 403);

  const address = { name: 'Test "Een"', street: 'Straat; deel', houseNumber: '1', postcode: '8500', municipality: 'Teststad', product: 'Brood', quantity: 2 };
  const name = 'manueel';
  const addresses = [{ ...address, location }, { ...address, location: null }];
  for (const invalid of [[], [{ ...address, street: ' ' }], [{ ...address, quantity: 0 }], [{ ...address, product: '' }], [null]])
    assert.equal((await post('/api/manual-versions', { name, addresses: invalid })).status, 400);
  const noProductAddress = { ...address, product: '', quantity: 0 };
  assert.equal((await post('/api/manual-versions', { name: 'manueel zonder product', addresses: [noProductAddress] })).status, 201);
  assert.equal((await readFile('/input/ritten-manueel zonder product.csv', 'utf8')).split('\r\n')[1],
    '"Test ""Een""";"Straat; deel";1;8500;Teststad;;1;;0;;0;;0');
  assert.equal((await post('/api/manual-versions', { name, addresses })).status, 201);
  assert.equal((await post('/api/manual-versions', { name, addresses })).status, 409);
  const saved = await readFile(`/input/ritten-${name}.csv`);
  assert.equal(saved.toString().split('\r\n')[1], '"Test ""Een""";"Straat; deel";1;8500;Teststad;Brood;2;;0;;0;;0');

  await writeVersionFile(name, 'address-check.json', JSON.stringify({
    createdAtUtc: '2026-01-01T00:00:00Z',
    inputSha256: createHash('sha256').update(saved).digest('hex'),
    totalRecords: 2,
    results: [2, 3].map(csvRecordNumber => ({ csvRecordNumber, status: 'needs_review', candidates: [] })),
  }));
  const review = await (await fetch(`${baseUrl}/api/versions/${name}/review`)).json();
  assert.equal(review.records[0].decision, 'accepted');
  assert.equal(review.records[0].selectedCandidateId, 'N/2');
  assert.equal(review.records[0].latitude, 50);
  assert.equal(review.records[0].candidates[0].candidateId, 'N/2');
  assert.equal(review.records[1].decision, 'pending');

  assert.equal((await fetch(`${baseUrl}/api/versions/${name}`, { method: 'DELETE', headers, body: '{}' })).status, 204);
  await assert.rejects(readFile(`/review/address-selections-${name}.json`), { code: 'ENOENT' });
});

test('matrix calculation rejects unknown versions and incomplete or stale reviews', async () => {
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await fetch(`${baseUrl}/api/versions/invalid/matrix-calculation`, request)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/versions/20000101T0000000000000Z/matrix-calculation`, request)).status, 404);
  const response = await fetch(`${baseUrl}/api/versions/${firstVersion}/matrix-calculation`, request);
  assert.equal(response.status, 409);
  assert.equal((await fetch(`${baseUrl}/api/versions/${secondVersion}/matrix-calculation`, request)).status, 409);
});

test('matrix endpoints start a validated snapshot and flag outdated output', async () => {
  const version = (await (await upload(csv)).json()).id;
  const report = {
    createdAtUtc: '2026-01-01T00:00:00Z',
    inputSha256: createHash('sha256').update(csv).digest('hex'),
    totalRecords: 1,
    results: [{ csvRecordNumber: 2, status: 'valid', latitude: 50, longitude: 3,
      candidates: [{ candidateId: 'test', geometryIsValid: true, latitude: 50, longitude: 3 }] }]
  };
  await writeVersionFile(version, 'address-check.json', JSON.stringify(report));
  const url = `${baseUrl}/api/versions/${version}/matrix-calculation`;
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await (await fetch(url)).json()).state, 'idle');
  const missingStart = await fetch(url, post);
  assert.equal(missingStart.status, 409);
  assert.match((await missingStart.json()).detail, /startlocatie/i);
  assert.equal(matrixInput, undefined);
  const review = await (await fetch(`${baseUrl}/api/versions/${version}/review`)).json();
  const oldLocations = [{ csvRecordNumber: 2, latitude: 50, longitude: 3 }];
  const fingerprint = createHash('sha256').update(JSON.stringify(oldLocations)).digest('hex').toUpperCase();
  matrixState = 'completed';
  await writeVersionFile(version, 'matrix.json', JSON.stringify({ metadata: {
    version, reviewFingerprint: review.sourceFingerprint, reviewUpdatedAtUtc: review.updatedAtUtc,
    locationFingerprint: fingerprint, locations: oldLocations
  } }));
  assert.equal((await (await fetch(url)).json()).state, 'stale');
  const routeUrl = `${baseUrl}/api/versions/${version}/route-calculation`;
  assert.equal((await fetch(routeUrl, post)).status, 409);
  assert.equal((await fetch(`${baseUrl}/api/versions/${version}/start-location`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'Test', latitude: 50, longitude: 3 })
  })).status, 200);
  assert.equal((await (await fetch(url)).json()).state, 'stale');
  assert.equal((await fetch(url, post)).status, 202);
  const locations = [{ csvRecordNumber: null, latitude: 50, longitude: 3 }, ...oldLocations];
  assert.deepEqual(matrixInput.locations, locations);
  assert.equal((await (await fetch(url)).json()).state, 'running');
  assert.equal((await fetch(url, post)).status, 409);
  matrixState = 'completed';
  const newFingerprint = createHash('sha256').update(JSON.stringify(locations)).digest('hex').toUpperCase();
  const matrix = JSON.stringify({ metadata: {
    version, reviewFingerprint: matrixInput.reviewFingerprint, reviewUpdatedAtUtc: matrixInput.reviewUpdatedAtUtc,
    locationFingerprint: newFingerprint, locations
  } });
  await writeVersionFile(version, 'matrix.json', matrix);
  assert.equal((await (await fetch(url)).json()).state, 'completed');
  assert.equal((await fetch(routeUrl, post)).status, 409);
  const driverUrl = `${baseUrl}/api/versions/${version}/settings/nmbDrivers`;
  const setDrivers = value => fetch(driverUrl, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value })
  });
  assert.equal((await setDrivers('0')).status, 200);
  assert.equal((await fetch(routeUrl, post)).status, 409);
  assert.equal((await setDrivers('1.5')).status, 200);
  assert.equal((await fetch(routeUrl, post)).status, 409);
  assert.equal((await setDrivers('1')).status, 200);
  assert.equal((await fetch(routeUrl, post)).status, 202);
  assert.equal(routeInput.driverCount, 1);
  assert.equal(routeInput.serviceSeconds, 60);
  assert.equal(routeInput.capacity, 60);
  assert.equal(routeInput.reloadSeconds, 600);
  assert.equal(routeInput.maxDifferenceMinutes, 30);
  assert.deepEqual(routeInput.deliveryCounts, [1]);
  assert.equal(routeInput.matrixSha256, createHash('sha256').update(matrix).digest('hex').toUpperCase());
  assert.equal((await (await fetch(routeUrl)).json()).state, 'running');
  assert.equal((await fetch(routeUrl, post)).status, 409);
  await writeVersionFile(version, 'routes.json', JSON.stringify({
    metadata: { version, driverCount: 1, matrixSha256: routeInput.matrixSha256 }, routes: []
  }));
  routeState = 'completed';
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  await writeVersionFile(version, 'routes.json', JSON.stringify({
    metadata: { version, driverCount: 1, matrixSha256: routeInput.matrixSha256,
      serviceTimeModel: 'per-location-visit-v1', serviceSecondsPerVisit: 60 }, routes: []
  }));
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  await writeVersionFile(version, 'routes.json', JSON.stringify({
    metadata: { version, driverCount: 1, matrixSha256: routeInput.matrixSha256,
      serviceTimeModel: 'per-location-visit-v1', serviceSecondsPerVisit: 60,
      optimization: 'vroom-capacity-multitrip-v2', deliveryUnitModel: 'one-delivery-per-unit-v1', inputSha256: routeInput.inputSha256,
      capacity: 60, reloadSeconds: 600, maxAllowedDifferenceSeconds: 1800 }, routes: []
  }));
  assert.equal((await (await fetch(routeUrl)).json()).state, 'completed');
  await writeVersionFile(version, 'routes.json', JSON.stringify({
    metadata: { version, driverCount: 1, matrixSha256: routeInput.matrixSha256,
      serviceTimeModel: 'per-location-visit-v1', serviceSecondsPerVisit: 60,
      optimization: 'vroom-capacity-multitrip-v2', deliveryUnitModel: 'one-delivery-per-unit-v1', inputSha256: routeInput.inputSha256,
      capacity: 60, reloadSeconds: 600, maxAllowedDifferenceSeconds: 1800 }, routes: []
  }));
  assert.equal((await (await fetch(routeUrl)).json()).state, 'completed');
  assert.equal((await fetch(`${baseUrl}/api/versions/${version}/routes`)).status, 200);
  const pdfUrl = `${baseUrl}/api/versions/${version}/driver-pdfs`;
  const pdfDataUrl = `${baseUrl}/api/versions/${version}/driver-pdf-data`;
  const pdfResponse = await fetch(pdfDataUrl);
  assert.equal(pdfResponse.status, 200);
  const pdfData = await pdfResponse.json();
  assert.ok(!('osmGeometry' in pdfData));
  assert.deepEqual(pdfData.deliveries, [{ csvRecordNumber: 2, name: 'Test', street: 'Straat; deel',
    houseNumber: '12', postcode: '8500', municipality: 'Teststad',
    products: [{ product: 'Brood', quantity: 1 }, { product: 'Fruit', quantity: 2 },
      { product: '', quantity: 0 }, { product: '', quantity: 0 }] }]);
  assert.deepEqual(pdfData.locations, locations);
  assert.equal((await (await fetch(pdfUrl)).json()).state, 'idle');
  assert.equal((await fetch(pdfUrl, post)).status, 202);
  assert.equal(pdfVersion, version);
  assert.equal((await fetch(pdfUrl, { ...post, headers: { ...post.headers, origin: 'http://example.test' } })).status, 403);
  const routeMapsUrl = `${baseUrl}/api/versions/${version}/route-maps`;
  const mapStatusResponse = await fetch(routeMapsUrl);
  assert.equal(mapStatusResponse.status, 200, await mapStatusResponse.clone().text());
  assert.equal((await mapStatusResponse.json()).state, 'idle');
  assert.equal((await fetch(routeMapsUrl, { ...post, headers: { ...post.headers, origin: 'http://example.test' } })).status, 403);
  assert.equal((await fetch(routeMapsUrl, post)).status, 202);
  assert.equal(routeMapVersion, version);
  assert.equal((await (await fetch(routeMapsUrl)).json()).state, 'running');
  assert.equal((await fetch(routeMapsUrl, post)).status, 409);
  const geometryUrl = `${baseUrl}/api/versions/${version}/route-geometry`;
  assert.equal((await fetch(geometryUrl)).status, 200);
  geometryAvailable = false;
  assert.equal((await fetch(geometryUrl)).status, 503);
  geometryAvailable = true;
  const serviceUrl = `${baseUrl}/api/versions/${version}/settings/serviceSeconds`;
  const setService = value => fetch(serviceUrl, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value })
  });
  assert.equal((await setService('90')).status, 200);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  assert.equal((await fetch(`${baseUrl}/api/versions/${version}/routes`)).status, 409);
  assert.equal((await fetch(geometryUrl)).status, 409);
  assert.equal((await fetch(pdfDataUrl)).status, 409);
  assert.equal((await fetch(pdfUrl, post)).status, 409);
  assert.equal((await fetch(routeMapsUrl, post)).status, 409);
  for (const invalid of ['0', '-1', '1.5', '', '2147483648']) {
    assert.equal((await setService(invalid)).status, 200);
    assert.equal((await fetch(routeUrl, post)).status, 409);
  }
  assert.equal((await fetch(serviceUrl, { method: 'DELETE' })).status, 204);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'completed');
  const setSetting = (key, value) => fetch(`${baseUrl}/api/versions/${version}/settings/${key}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value })
  });
  assert.equal((await setSetting('Capacity', '2')).status, 200);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  assert.equal((await setSetting('Capacity', '0')).status, 200);
  assert.equal((await fetch(routeUrl, post)).status, 409);
  assert.equal((await setSetting('Capacity', '60')).status, 200);
  assert.equal((await setSetting('reloadSeconds', '20')).status, 200);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  assert.equal((await setSetting('reloadSeconds', '10')).status, 200);
  assert.equal((await setSetting('maxDifferenceMinutes', '45')).status, 200);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  for (const invalid of ['-1', '1.5', '', '2147483648']) {
    assert.equal((await setSetting('maxDifferenceMinutes', invalid)).status, 200);
    assert.equal((await fetch(routeUrl, post)).status, 409);
  }
  assert.equal((await setSetting('maxDifferenceMinutes', '0')).status, 200);
  assert.equal((await fetch(routeUrl, post)).status, 202);
  assert.equal(routeInput.maxDifferenceMinutes, 0);
  routeState = 'completed';
  assert.equal((await setSetting('maxDifferenceMinutes', '30')).status, 200);
  await writeVersionFile(version, 'matrix.json', `${matrix} `);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  await writeVersionFile(version, 'matrix.json', matrix);
  assert.equal((await setDrivers('2')).status, 200);
  assert.equal((await (await fetch(routeUrl)).json()).state, 'stale');
  assert.equal((await fetch(`${baseUrl}/api/versions/${version}/routes`)).status, 409);
  assert.equal((await fetch(routeUrl, post)).status, 409);
  matrixState = 'idle';
  routeState = 'idle';
});

test('route calculation rejects unknown versions and invalid inputs', async () => {
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await fetch(`${baseUrl}/api/versions/invalid/route-calculation`, request)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/versions/20000101T0000000000000Z/route-calculation`, request)).status, 404);
  const response = await fetch(`${baseUrl}/api/versions/${firstVersion}/route-calculation`, request);
  assert.equal(response.status, 409);
});

test('geometry requires a complete current review and matches its selected locations', async () => {
  geometryVersion = (await (await upload(csv)).json()).id;
  const url = `${baseUrl}/api/versions/${geometryVersion}/osm-geometry`;
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  await writeVersionFile(geometryVersion, 'address-check.json', JSON.stringify({
    inputSha256: createHash('sha256').update(csv).digest('hex'),
    totalRecords: 1,
    results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [
      { candidateId: 'N/1', geometryIsValid: true, latitude: 50, longitude: 3 }
    ] }]
  }));
  assert.equal((await fetch(url, post)).status, 409);
  assert.equal(geometryStartCount, 0);
  const reviewUrl = `${baseUrl}/api/versions/${geometryVersion}/review/2`;
  const decide = (decision, extra) => fetch(reviewUrl, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision, ...extra })
  });
  assert.equal((await decide('unresolved', { notes: 'Test' })).status, 200);
  assert.equal((await fetch(url, post)).status, 409);
  assert.equal((await decide('accepted', { candidateId: 'N/1' })).status, 200);
  assert.equal((await fetch(url)).status, 404);
  const reportBytes = await readVersionFile(geometryVersion, 'address-check.json');
  const reviewFile = `/review/address-review-${geometryVersion}.json`;
  const geometry = { type: 'FeatureCollection', features: [], metadata: {
    sourceReportSha256: createHash('sha256').update(reportBytes).digest('hex'),
    sourceReviewSha256: createHash('sha256').update(await readFile(reviewFile)).digest('hex'),
  } };
  await writeVersionFile(geometryVersion, 'osm-geometry.geojson', JSON.stringify(geometry));
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/geo\+json/);
  assert.deepEqual(await response.json(), geometry);
  assert.equal((await decide('accepted', { candidateId: 'N/1', notes: 'Gewijzigd' })).status, 200);
  assert.equal((await fetch(url)).status, 409);
  geometry.metadata.sourceReviewSha256 = createHash('sha256').update(await readFile(reviewFile)).digest('hex');
  await writeVersionFile(geometryVersion, 'osm-geometry.geojson', JSON.stringify(geometry));
  assert.equal((await fetch(url)).status, 200);
  geometry.metadata.sourceReportSha256 = 'BAD';
  await writeVersionFile(geometryVersion, 'osm-geometry.geojson', JSON.stringify(geometry));
  assert.equal((await fetch(url)).status, 409);
  await writeVersionFile(geometryVersion, 'osm-geometry.geojson', '[]');
  assert.equal((await fetch(url)).status, 409);
});

test('address check requires a valid version and origin and checks service readiness', async () => {
  const checkUrl = `${baseUrl}/api/versions/${firstVersion}/address-check`;
  assert.equal((await (await fetch(checkUrl)).json()).state, 'idle');
  assert.equal((await fetch(`${baseUrl}/api/versions/invalid/address-check`)).status, 404);
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 403);
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://other.example' }, body: '{}' })).status, 403);
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://routing.localtest.me' }, body: '{}' })).status, 403);
  const corsResponse = await fetch(checkUrl, { headers: { origin: 'https://routing.localtest.me' } });
  assert.equal(corsResponse.headers.get('access-control-allow-origin'), 'https://routing.localtest.me');
  photonReady = false;
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://routeplanner-ui:8080' }, body: '{}' })).status, 503);
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 503);
  assert.equal(startCount, 0);
  photonReady = true;
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://routing.localtest.me' }, body: '{}' })).status, 202);
  assert.equal((await (await fetch(checkUrl)).json()).state, 'running');
  assert.equal((await fetch(checkUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 409);
  assert.equal(startCount, 1);
});

test('address-check progress belongs to the active run and only the geocoding phase', async () => {
  const url = `${baseUrl}/api/versions/${firstVersion}/address-check`;
  const progressName = 'address-check-progress.json';
  brokerState = 'running';
  brokerPhase = 'geocoding';
  brokerRunId = 'new-run';
  let status = await (await fetch(url)).json();
  assert.equal(status.completed, null);
  await writeVersionFile(firstVersion, progressName, JSON.stringify({ RunId: 'old-run', Completed: 4, Total: 4 }));
  status = await (await fetch(url)).json();
  assert.equal(status.completed, null);
  await writeVersionFile(firstVersion, progressName, JSON.stringify({ RunId: 'new-run', Completed: 2, Total: 4 }));
  status = await (await fetch(url)).json();
  assert.equal(status.completed, 2);
  assert.equal(status.total, 4);
  assert.equal((await (await fetch(`${baseUrl}/api/versions/${secondVersion}/address-check`)).json()).completed, null);
  brokerPhase = 'geometry';
  assert.equal((await (await fetch(url)).json()).completed, null);
  brokerPhase = 'geocoding';
  for (const invalid of ['{', 'null', '{}', JSON.stringify({ RunId: 'new-run', Completed: 5, Total: 4 })]) {
    await writeVersionFile(firstVersion, progressName, invalid);
    assert.equal((await fetch(url)).status, 503);
  }
  brokerState = 'idle';
  brokerPhase = null;
  brokerRunId = null;
});

test('geometry refresh validates version and origin and reports its status', async () => {
  const url = `${baseUrl}/api/versions/${geometryVersion}/osm-geometry`;
  const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };
  assert.equal((await (await fetch(`${url}/status`)).json()).state, 'idle');
  assert.equal((await fetch(`${baseUrl}/api/versions/invalid/osm-geometry`, request)).status, 404);
  assert.equal((await fetch(url, { ...request, headers: { 'content-type': 'text/plain' } })).status, 403);
  assert.equal((await fetch(url, { ...request, headers: { ...request.headers, origin: 'https://other.example' } })).status, 403);
  const withoutReport = (await (await upload(csv)).json()).id;
  assert.equal((await fetch(`${baseUrl}/api/versions/${withoutReport}/osm-geometry`, request)).status, 404);
  assert.equal((await fetch(url, request)).status, 202);
  assert.equal((await (await fetch(`${url}/status`)).json()).state, 'running');
  assert.equal((await fetch(url, request)).status, 409);
  assert.equal(geometryStartCount, 1);
});

test('planning summaries and confirmed deletion are scoped and reject active or unavailable jobs', async () => {
  const version = (await (await upload(csv, 'text/csv', 'Te verwijderen')).json()).id;
  const other = (await (await upload(csv, 'text/csv', 'Te verwijderen Extra')).json()).id;
  const root = `${baseUrl}/api/versions/${encodeURIComponent(version)}`;
  const remove = () => fetch(root, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.deepEqual(await (await fetch(`${root}/summary`)).json(), {
    id: version, deliveries: 1, hasReview: false, accepted: null, pending: null, unresolved: null
  });
  await writeVersionFile(version, 'address-check.json', JSON.stringify({
    inputSha256: createHash('sha256').update(csv).digest('hex'),
    totalRecords: 1, results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [] }]
  }));
  assert.deepEqual(await (await fetch(`${root}/summary`)).json(), {
    id: version, deliveries: 1, hasReview: true, accepted: 0, pending: 1, unresolved: 0
  });
  await writeVersionFile(other, 'keep.txt', 'keep');
  await mkdir(`/source/${version}/route-maps`, { recursive: true });
  await writeFile(`/source/${version}/route-maps/test.png`, 'synthetic');
  await mkdir('/review/archive', { recursive: true });
  const archive = `/review/archive/address-review-${version}-20260101T123456789Z-${'a'.repeat(32)}.json`;
  const otherArchive = `/review/archive/address-review-${other}-20260101T123456789Z-${'b'.repeat(32)}.json`;
  await writeFile(archive, '{}');
  await writeFile(otherArchive, '{}');
  assert.equal((await fetch(root, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(root, { method: 'DELETE', headers: { 'content-type': 'application/json', origin: 'https://other.example' }, body: '{}' })).status, 403);
  brokerState = 'idle'; geometryState = 'idle'; matrixState = 'idle'; routeState = 'idle'; routeMapState = 'idle'; pdfState = 'idle';
  for (const setRunning of [
    () => { brokerState = 'running'; }, () => { geometryState = 'running'; },
    () => { matrixState = 'running'; }, () => { routeState = 'running'; },
    () => { routeMapState = 'running'; }, () => { pdfState = 'running'; }
  ]) {
    setRunning();
    assert.equal((await remove()).status, 409);
    assert.equal(await readFile(`/input/ritten-${version}.csv`, 'utf8'), csv);
    brokerState = 'idle'; geometryState = 'idle'; matrixState = 'idle'; routeState = 'idle'; routeMapState = 'idle'; pdfState = 'idle';
  }
  geometryStatusAvailable = false;
  assert.equal((await remove()).status, 503);
  geometryStatusAvailable = true;

  let releaseStatus;
  let enteredStatus;
  geometryStatusGate = new Promise(resolve => { releaseStatus = resolve; });
  const entered = new Promise(resolve => { enteredStatus = resolve; });
  geometryStatusEntered = enteredStatus;
  const deleting = remove();
  await entered;
  const previousStarts = startCount;
  const starting = fetch(`${root}/address-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  releaseStatus();
  assert.equal((await deleting).status, 204);
  assert.equal((await starting).status, 404);
  assert.equal(startCount, previousStarts);
  geometryStatusGate = null;
  geometryStatusEntered = null;
  assert.equal((await fetch(root)).status, 404);
  await assert.rejects(readFile(`/input/ritten-${version}.csv`), { code: 'ENOENT' });
  await assert.rejects(readFile(`/source/${version}/route-maps/test.png`), { code: 'ENOENT' });
  await assert.rejects(readFile(`/review/address-review-${version}.json`), { code: 'ENOENT' });
  await assert.rejects(readFile(archive), { code: 'ENOENT' });
  assert.equal(await readFile(`/source/${other}/keep.txt`, 'utf8'), 'keep');
  assert.equal(await readFile(otherArchive, 'utf8'), '{}');
  assert.equal((await remove()).status, 404);
});

test('deletion handles legacy data and never follows output directory links', async () => {
  brokerState = 'idle'; geometryState = 'idle'; matrixState = 'idle'; routeState = 'idle'; routeMapState = 'idle'; pdfState = 'idle';
  const remove = version => fetch(`${baseUrl}/api/versions/${version}`, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}'
  });
  await writeFile('/input/ritten.csv', csv);
  await writeVersionFile('legacy', 'result.txt', 'legacy');
  await writeFile('/review/address-review.json', '{}');
  const legacyArchive = `/review/archive/address-review-20260101T123456789Z-${'c'.repeat(32)}.json`;
  await writeFile(legacyArchive, '{}');
  assert.equal((await remove('legacy')).status, 204);
  await assert.rejects(readFile('/input/ritten.csv'), { code: 'ENOENT' });
  await assert.rejects(readFile('/review/address-review.json'), { code: 'ENOENT' });
  await assert.rejects(readFile(legacyArchive), { code: 'ENOENT' });

  const target = '/source/link-target';
  await mkdir(target, { recursive: true });
  await writeFile(`${target}/keep.txt`, 'keep');
  const linked = (await (await upload(csv, 'text/csv', 'Koppeling')).json()).id;
  await symlink(target, `/source/${linked}`, 'dir');
  assert.equal((await remove(linked)).status, 409);
  assert.equal(await readFile(`/input/ritten-${linked}.csv`, 'utf8'), csv);
  assert.equal(await readFile(`${target}/keep.txt`, 'utf8'), 'keep');

  const nested = (await (await upload(csv, 'text/csv', 'Geneste koppeling')).json()).id;
  await mkdir(`/source/${nested}`);
  await symlink(target, `/source/${nested}/link`, 'dir');
  assert.equal((await remove(nested)).status, 204);
  assert.equal(await readFile(`${target}/keep.txt`, 'utf8'), 'keep');
});

test('planning summaries support older inputs when a valid address review exists', async () => {
  const version = (await (await upload(csv, 'text/csv', 'Oud aantal')).json()).id;
  const olderCsv = csv.replace(';Teststad;1;ja;', ';Teststad;;ja;');
  await writeFile(`/input/ritten-${version}.csv`, olderCsv);
  await writeVersionFile(version, 'address-check.json', JSON.stringify({
    inputSha256: createHash('sha256').update(olderCsv).digest('hex'),
    totalRecords: 1, results: [{ csvRecordNumber: 2, status: 'needs_review', candidates: [] }]
  }));
  const response = await fetch(`${baseUrl}/api/versions/${encodeURIComponent(version)}/summary`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: version, deliveries: 1, hasReview: true, accepted: 0, pending: 1, unresolved: 0
  });
});