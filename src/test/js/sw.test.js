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

test('App Shell: install precarga las 8 rutas y sus recursos', async function () {
  const env = createSwEnvironment();

  await env.triggerInstall();

  const rutas = [
    '/', '/inventario', '/proveedores', '/ventas', '/pedidos', '/caja', '/reportes', '/configuracion'
  ];
  rutas.forEach(function (ruta) {
    assert.ok(env.cacheMap.has('https://tienda.test' + ruta), 'debe precachear ' + ruta);
  });
  assert.ok(env.cacheMap.has('https://tienda.test/css/styles.css'));
  assert.ok(env.cacheMap.has('https://tienda.test/js/app.js'));
  assert.ok(env.cacheMap.has('https://tienda.test/js/dashboard-stats.js'));
  assert.ok(env.cacheMap.has('https://tienda.test/icons/icon.svg'));
});

test('navegacion offline: sirve el HTML cacheado y no un 503', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/inventario';
  env.cacheMap.set(url, new FakeResponse('<html>inventario</html>', { status: 200 }));
  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });

  const response = await env.triggerFetch({ url: url, method: 'GET', mode: 'navigate' });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>inventario</html>');
});

test('navegacion offline sin pagina cacheada: cae al shell "/"', async function () {
  const env = createSwEnvironment();
  env.cacheMap.set('https://tienda.test/', new FakeResponse('<html>shell</html>', { status: 200 }));
  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });

  const response = await env.triggerFetch({
    url: 'https://tienda.test/no-existe', method: 'GET', mode: 'navigate'
  });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<html>shell</html>');
});

test('navegacion online: network-first actualiza el HTML cacheado', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/ventas';
  env.cacheMap.set(url, new FakeResponse('<html>viejo</html>', { status: 200 }));
  env.fetchCtl.setHandler(async function () {
    return new FakeResponse('<html>nuevo</html>', { status: 200 });
  });

  const response = await env.triggerFetch({ url: url, method: 'GET', mode: 'navigate' });
  await Promise.all(env.waitUntilCalls);

  assert.equal(await response.text(), '<html>nuevo</html>');
  assert.equal(await env.cacheMap.get(url).text(), '<html>nuevo</html>');
});

test('imagenes de producto: cachea solo respuestas exitosas y sirve offline', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/api/products/7/image';
  env.fetchCtl.setHandler(async function () {
    return new FakeResponse('IMAGEN', { status: 200 });
  });

  const online = await env.triggerFetch(request(url));
  await Promise.all(env.waitUntilCalls);
  assert.equal(await online.text(), 'IMAGEN');

  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });
  const offline = await env.triggerFetch(request(url));
  assert.equal(await offline.text(), 'IMAGEN');
});

test('imagenes de producto: no cachea 404 y devuelve 503 sin red', async function () {
  const env = createSwEnvironment();
  const url = 'https://tienda.test/api/products/8/image';
  env.fetchCtl.setHandler(async function () {
    return new FakeResponse('no encontrada', { status: 404 });
  });

  const online = await env.triggerFetch(request(url));
  assert.equal(online.status, 404);

  env.fetchCtl.setHandler(async function () { throw new Error('sin red'); });
  const offline = await env.triggerFetch(request(url));
  assert.equal(offline.status, 503);
});
