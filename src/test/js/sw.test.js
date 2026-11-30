'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSwEnvironment, FakeResponse } = require('./harness');

function request(url, method) {
  return { url: url, method: method || 'GET' };
}

test('H4: fallo de red en recurso no cacheado devuelve 503, no 200 vacio', async function () {
  const env = createSwEnvironment();
  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });

  const response = await env.triggerFetch(request('https://tienda.test/js/app.js'));

  assert.equal(response.status, 503);
  assert.equal(response.ok, false);
  assert.equal(await response.text(), 'Sin conexión');
  assert.equal(env.fetchCtl.calls.length, 1);
});

test('H4: /api/ nunca se sirve desde cache aunque exista una respuesta guardada', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/api/products';
  env.cacheMap.set(url, new FakeResponse('STALE', { status: 200 }));
  env.fetchCtl.setHandler(async function () {
    return new FakeResponse({ fresh: true }, { status: 200 });
  });

  const response = await env.triggerFetch(request(url));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { fresh: true }, 'debe servirse la respuesta de red');
  assert.equal(env.fetchCtl.calls.length, 1, 'debe consultarse la red aunque haya cache');
});

test('H4: /api/ con fallo de red devuelve 503 JSON (no la copia cacheada)', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/api/products';
  env.cacheMap.set(url, new FakeResponse('STALE', { status: 200 }));
  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });

  const response = await env.triggerFetch(request(url));

  assert.equal(response.status, 503);
  assert.equal(response.ok, false);
  assert.deepEqual(await response.json(), { message: 'Sin conexión con el servidor.' });
  assert.equal(env.fetchCtl.calls.length, 1);
});
