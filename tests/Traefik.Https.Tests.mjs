import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const certificateDirectory = process.env.TEST_CERT_DIR || '/certificates';
const root = await readFile(`${certificateDirectory}/root-ca.crt`);
const certificates = {
  'routing.localtest.me': new X509Certificate(await readFile(`${certificateDirectory}/routing.localtest.me.crt`)),
  'routing-api.localtest.me': new X509Certificate(await readFile(`${certificateDirectory}/routing-api.localtest.me.crt`)),
};

function request(hostname, secure, proxy = 'traefik') {
  return new Promise((resolve, reject) => {
    const client = secure ? https : http;
    const req = client.request({
      hostname: proxy,
      port: secure ? 8443 : 8000,
      servername: hostname,
      headers: { host: hostname },
      ...(secure ? { ca: root } : {}),
      timeout: 5000,
    }, response => {
      const peer = secure ? response.socket.getPeerCertificate() : undefined;
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body, peer }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Proxy request timed out.')));
    req.on('error', reject);
    req.end();
  });
}

async function waitForProxy(hostname, proxy) {
  const deadline = Date.now() + 20000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await request(hostname, true, proxy);
      if (response.status === 200) return response;
      lastError = new Error(`Unexpected proxy status: ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Proxy did not become ready: ${lastError?.message}`);
}

test('only HTTPS serves the UI and API with their matching trusted certificates', async () => {
  const ui = await waitForProxy('routing.localtest.me', 'traefik');
  for (const hostname of Object.keys(certificates)) {
    const response = hostname === 'routing.localtest.me' ? ui : await request(hostname, true);
    assert.equal(response.status, 200);
    assert.equal(response.body, hostname);
    assert.equal(response.peer.fingerprint256, certificates[hostname].fingerprint256);
    assert.equal((await request(hostname, false)).status, 404);
  }
  const photon = await request('photon.localtest.me', false);
  assert.equal(photon.status, 200);
  assert.equal(photon.body, 'photon.localtest.me');
  await assert.rejects(request('unknown.localtest.me', true));
});

test('a mismatched UI key cannot fall back to a different TLS certificate', async () => {
  await waitForProxy('routing-api.localtest.me', 'traefik-invalid');
  await assert.rejects(request('routing.localtest.me', true, 'traefik-invalid'));
});
