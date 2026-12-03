'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEnvironment } = require('./harness');
const { FakeIndexedDB } = require('./fake-idb');
const StatsCalc = require('../../main/resources/static/js/dashboard-stats.js');

const flush = () => new Promise(function (resolve) { setImmediate(resolve); });

function changedEvents(env) {
  const seen = [];
  env.events.addEventListener('animestock:products-changed', function (event) {
    seen.push(event.detail);
  });
  return seen;
}

async function seedLocal(env, localId, sku, serverId, idempotencyKey) {
  await env.IDB.putProduct({
    localId: localId,
    serverId: serverId === undefined ? null : serverId,
    sku: sku,
    name: 'Local ' + localId,
    price: 10,
    stock: 2,
    syncStatus: 'synced',
    lastError: null
  });
  await env.IDB.upsertMutation({
    entity: 'product',
    operation: 'update',
    localId: localId,
    idempotencyKey: idempotencyKey || ('seed-' + localId),
    payload: { sku: sku }
  });
}

test('H1: upsertMutation es get+put atomico; no duplica y no rehabilita done', async function () {
  const env = await createEnvironment();
  const base = {
    entity: 'product',
    operation: 'create',
    localId: 'p1',
    idempotencyKey: 'k1',
    payload: { nombre: 'A' }
  };

  const [first, second] = await Promise.all([
    env.IDB.upsertMutation(base),
    env.IDB.upsertMutation(Object.assign({}, base, { payload: { nombre: 'B' } }))
  ]);
  assert.equal(first, second, 'dos upserts concurrentes con la misma clave deben devolver el mismo id');

  let pending = await env.IDB.getMutationsByStatus('pending');
  assert.equal(pending.length, 1, 'no debe duplicarse la mutacion por idempotencyKey');
  assert.equal(pending[0].payload.nombre, 'B', 'la segunda escritura debe quedar guardada');

  await env.IDB.updateMutation(first, { status: 'done' });
  const third = await env.IDB.upsertMutation(Object.assign({}, base, { payload: { nombre: 'C' } }));
  assert.equal(third, first, 'la mutacion done se devuelve, no se crea otra');

  const done = await env.IDB.getMutationByIdempotencyKey('k1');
  assert.equal(done.status, 'done', 'una mutacion done no se rehabilita');
  assert.equal(done.payload.nombre, 'B', 'una mutacion done no se reescribe');
});

test('H2: claimMutation entrega una sola mutacion a dos llamadas concurrentes y respeta nextRetryAt', async function () {
  const env = await createEnvironment();
  const id = await env.IDB.upsertMutation({
    entity: 'product',
    operation: 'update',
    localId: 'p',
    idempotencyKey: 'k2',
    payload: { sku: 'S' }
  });

  const [claimed, skipped] = await Promise.all([
    env.IDB.claimMutation('k2'),
    env.IDB.claimMutation('k2')
  ]);
  assert.ok(claimed, 'la primera llamada debe reclamar la mutacion');
  assert.equal(claimed.id, id);
  assert.equal(claimed.status, 'syncing');
  assert.equal(skipped, null, 'la segunda llamada concurrente no debe recibirla');

  let stored = await env.IDB.getMutationByIdempotencyKey('k2');
  assert.equal(stored.status, 'syncing');

  await env.IDB.updateMutation(id, {
    status: 'pending',
    nextRetryAt: new Date(env.clock.now() + 10000).toISOString()
  });
  assert.equal(await env.IDB.claimMutation('k2'), null, 'no debe reclamarse antes de nextRetryAt');
  env.clock.advance(10000);
  const afterDelay = await env.IDB.claimMutation('k2');
  assert.ok(afterDelay, 'debe reclamarse una vez vencido nextRetryAt');
});

test('H3/M1: putProduct propaga ConstraintError aunque tx.error sea null (Edge)', async function () {
  const env = await createEnvironment();
  const base = {
    anime: 'Serie', category: 'Figuras', categoryId: 1,
    price: 10, stock: 1, syncStatus: 'synced', lastError: null
  };

  await env.IDB.putProduct(Object.assign({}, base, { localId: 'dup-a', name: 'A', sku: 'SKU-UNICO' }));
  let caught = null;
  try {
    await env.IDB.putProduct(Object.assign({}, base, { localId: 'dup-b', name: 'B', sku: 'SKU-UNICO' }));
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'el segundo SKU duplicado debe rechazar');
  assert.equal(caught.name, 'ConstraintError', 'no debe rechazarse con null ni con Error genérico');
  assert.match(String(caught.message), /by_sku|indice unico/i);
  assert.ok(await env.IDB.getProduct('dup-a'), 'la fila legítima debe conservarse');
  assert.equal(await env.IDB.getProduct('dup-b'), null, 'la fila duplicada no debe guardarse');
});

test('H3: colision de SKU con registro local que TIENE serverId', async function () {
  const env = await createEnvironment();
  const events = changedEvents(env);
  await seedLocal(env, 'local-a', 'SKU-DUP', 111, 'm-local-a');

  const result = await env.Products.cacheServerProduct({
    id: 222, sku: 'SKU-DUP', name: 'Fila del servidor', price: 99, stock: 9
  });

  assert.equal(result, null, 'no debe devolverse la fila del servidor');
  assert.equal(await env.IDB.getProductByServerId(222), null, 'no debe cachearse la fila del servidor');

  const local = await env.IDB.getProduct('local-a');
  assert.equal(local.name, 'Local local-a', 'no debe fusionarse automaticamente por SKU');
  assert.equal(local.price, 10, 'no deben copiarse campos del servidor');
  assert.equal(local.syncStatus, 'error');
  assert.match(local.lastError, /conflicto/i);

  const mutations = await env.IDB.getMutationsByLocalId('local-a');
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].status, 'error');
  assert.match(mutations[0].lastError, /conflicto/i);
  assert.ok(events.some(function (d) { return d.reason === 'product:sku-conflict'; }),
    'debe emitirse product:sku-conflict');
});

test('H3: colision de SKU con registro local SIN serverId', async function () {
  const env = await createEnvironment();
  const events = changedEvents(env);
  await seedLocal(env, 'local-b', 'SKU-DUP', null, 'm-local-b');

  const result = await env.Products.cacheServerProduct({
    id: 333, sku: 'SKU-DUP', name: 'Fila del servidor', price: 77, stock: 4
  });

  assert.equal(result, null);
  assert.equal(await env.IDB.getProductByServerId(333), null);
  const local = await env.IDB.getProduct('local-b');
  assert.equal(local.serverId, null, 'no debe asignarse el serverId del servidor al registro local');
  assert.equal(local.name, 'Local local-b');
  assert.equal(local.syncStatus, 'error');
  assert.match(local.lastError, /conflicto/i);
  const mutations = await env.IDB.getMutationsByLocalId('local-b');
  assert.equal(mutations[0].status, 'error');
  assert.ok(events.some(function (d) { return d.reason === 'product:sku-conflict'; }));
});

test('M1: exito confirmado deja producto synced y mutacion done', async function () {
  const env = await createEnvironment();
  env.fetchCtl.setHandler(async function () {
    return new env.Response({ id: 50, sku: 'A', name: 'X', price: 10, stock: 1 });
  });

  const created = await env.Products.createProduct({ nombre: 'X', sku: 'A', precio: 10, stock: 1 });
  const result = await env.Sync.syncNow('test', { refresh: false });

  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  const product = await env.IDB.getProduct(created.localId);
  assert.equal(product.syncStatus, 'synced');
  assert.equal(product.serverId, 50);
  const mutations = await env.IDB.getMutationsByLocalId(created.localId);
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].operation, 'create');
  assert.equal(mutations[0].status, 'done');
});

test('M1: servidor acepta pero el guardado local falla por indice unico', async function () {
  const env = await createEnvironment();
  const events = changedEvents(env);
  await env.IDB.putProduct({
    localId: 'otro', sku: 'COLLIDE', serverId: 999,
    name: 'Otro', price: 1, stock: 1, syncStatus: 'synced'
  });

  const created = await env.Products.createProduct({ nombre: 'P1', sku: 'TEMP', precio: 1, stock: 1 });
  env.fetchCtl.setHandler(async function (url, options) {
    if (options.method === 'POST') {
      return new env.Response({ id: 10, sku: 'COLLIDE', name: 'P1', price: 1, stock: 1 });
    }
    if (options.method === 'PUT') {
      return new env.Response({ id: 10, sku: 'SAFE', name: 'P1', price: 1, stock: 1 });
    }
    throw new Error('metodo inesperado: ' + options.method);
  });

  const result = await env.Sync.syncNow('test', { refresh: false });
  assert.equal(result.failed, 0);
  assert.equal(env.fetchCtl.calls.filter(function (c) { return c.method === 'POST'; }).length, 1,
    'la peticion ya aceptada no debe reenviarse');

  const mutations = await env.IDB.getMutationsByLocalId(created.localId);
  assert.ok(mutations.length >= 1);
  assert.equal(mutations[0].operation, 'create');
  assert.equal(mutations[0].status, 'done', 'la mutacion aceptada queda cerrada');
  assert.ok(mutations.every(function (m) { return m.status !== 'pending'; }),
    'no deben quedar mutaciones pendientes sin seguimiento');

  const product = await env.IDB.getProduct(created.localId);
  assert.ok(['synced', 'pending', 'error'].indexOf(product.syncStatus) !== -1);
  if (product.syncStatus === 'pending') {
    assert.ok(mutations.some(function (m) { return m.operation === 'update' && m.status === 'pending'; }),
      'pending requiere un UPDATE de seguimiento');
  }
  if (product.syncStatus === 'error') {
    assert.match(product.lastError, /conflicto/i);
  }
  const other = await env.IDB.getProduct('otro');
  assert.equal(other.sku, 'COLLIDE', 'el otro registro local no debe ser sobrescrito');
  assert.ok(events.some(function (d) { return d.reason === 'product:sku-conflict'; }));
});

test('M2: UPDATE reintenta a 5s/15s/60s y el cuarto fallo pasa a error', async function () {
  const env = await createEnvironment();
  await env.IDB.putProduct({
    localId: 'p', sku: 'S', serverId: 7, name: 'P',
    price: 1, stock: 1, syncStatus: 'pending'
  });
  await env.IDB.upsertMutation({
    entity: 'product', operation: 'update', localId: 'p',
    idempotencyKey: 'u', payload: { sku: 'S' }
  });
  env.fetchCtl.setHandler(async function () {
    return new env.Response({ message: 'fallo' }, { status: 503 });
  });

  const delays = [5000, 15000, 60000];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const result = await env.Sync.syncNow('t', { refresh: false });
    assert.equal(result.failed, 1, 'intento ' + attempt);
    const mutation = await env.IDB.getMutationByIdempotencyKey('u');
    if (attempt <= 3) {
      assert.equal(mutation.status, 'pending', 'intento ' + attempt);
      assert.equal(mutation.retryCount, attempt, 'intento ' + attempt);
      assert.equal(new Date(mutation.nextRetryAt).getTime(),
        env.clock.now() + delays[attempt - 1], 'delay del intento ' + attempt);
      env.clock.advance(delays[attempt - 1]);
    } else {
      assert.equal(mutation.status, 'error');
      assert.equal(mutation.retryCount, 4);
      assert.match(mutation.lastError, /fallo/);
    }
  }
  assert.equal(env.fetchCtl.calls.filter(function (c) { return c.method === 'PUT'; }).length, 4,
    'deben hacerse 4 intentos en total: inicial + 3 reintentos');
});

test('M3: sin producto al reclamar no se encola UPDATE de seguimiento', async function () {
  const env = await createEnvironment();
  const created = await env.Products.createProduct({ nombre: 'P', sku: 'S', precio: 1, stock: 1 });
  env.fetchCtl.setHandler(async function (url, options) {
    if (options.method === 'POST') {
      await env.IDB.deleteProduct(created.localId);
      return new env.Response({ id: 11, sku: 'S', name: 'P', price: 1, stock: 1 });
    }
    throw new Error('PUT inesperado: no debio encolarse follow-up');
  });

  const result = await env.Sync.syncNow('t', { refresh: false });
  assert.equal(result.processed, 1);
  assert.equal(result.failed, 0);
  const mutations = await env.IDB.getMutationsByLocalId(created.localId);
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].operation, 'create');
  assert.equal(mutations[0].status, 'done');
  assert.equal(env.fetchCtl.calls.filter(function (c) { return c.method === 'PUT'; }).length, 0);
  assert.equal(await env.IDB.countProducts(), 0);
});

test('M4: follow-up encolado en completeSuccess se procesa en la MISMA corrida', async function () {
  const env = await createEnvironment();
  const created = await env.Products.createProduct({ nombre: 'P', sku: 'S', precio: 1, stock: 1 });
  env.fetchCtl.setHandler(async function (url, options) {
    if (options.method === 'POST') {
      env.clock.advance(1);
      await env.IDB.updateProduct(created.localId, { precio: 999 });
      return new env.Response({ id: 12, sku: 'S', name: 'P', price: 1, stock: 1 });
    }
    if (options.method === 'PUT') {
      return new env.Response({ id: 12, sku: 'S', name: 'P', price: 999, stock: 1 });
    }
    throw new Error('metodo inesperado: ' + options.method);
  });

  const result = await env.Sync.syncNow('t', { refresh: false });
  assert.equal(result.processed, 2, 'CREATE + UPDATE de seguimiento en una sola corrida');
  assert.equal(result.failed, 0);
  const mutations = await env.IDB.getMutationsByLocalId(created.localId);
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations.map(function (m) { return m.status; }), ['done', 'done']);
  const product = await env.IDB.getProduct(created.localId);
  assert.equal(product.syncStatus, 'synced');
  assert.equal(product.price, 999);
  assert.ok(env.fetchCtl.calls.some(function (c) { return c.method === 'PUT'; }));
});

test('M5/H6: recupera syncing abandonado dos veces; UPDATE se reencola y CREATE pasa a error', async function () {
  const env = await createEnvironment();
  const base = env.clock.now();

  await env.IDB.putProduct({
    localId: 'lu', sku: 'SU', serverId: 21, name: 'U',
    price: 1, stock: 1, syncStatus: 'syncing', lastError: 'viejo'
  });
  const updateId = await env.IDB.upsertMutation({
    entity: 'product', operation: 'update', localId: 'lu',
    idempotencyKey: 'u-key', payload: { sku: 'SU' }
  });
  await env.IDB.updateMutation(updateId, {
    status: 'syncing',
    retryCount: 3,
    lastError: 'viejo',
    nextRetryAt: new Date(base + 600000).toISOString(),
    lastAttemptAt: new Date(base - 3 * 60000).toISOString()
  });

  env.Sync.start();
  await flush();

  let mutation = await env.IDB.getMutationByIdempotencyKey('u-key');
  assert.equal(mutation.status, 'pending');
  assert.equal(mutation.retryCount, 0, 'la recuperacion limpia retryCount');
  assert.equal(mutation.lastError, null, 'la recuperacion limpia lastError');
  assert.equal(mutation.nextRetryAt, null, 'la recuperacion limpia nextRetryAt');
  let product = await env.IDB.getProduct('lu');
  assert.equal(product.syncStatus, 'pending');
  assert.equal(product.lastError, null);

  await env.IDB.putProduct({
    localId: 'lc', sku: 'SC', serverId: null, name: 'C',
    price: 1, stock: 1, syncStatus: 'syncing', lastError: 'viejo'
  });
  const createId = await env.IDB.upsertMutation({
    entity: 'product', operation: 'create', localId: 'lc',
    idempotencyKey: 'c-key', payload: { sku: 'SC' }
  });
  await env.IDB.updateMutation(createId, {
    status: 'syncing',
    retryCount: 2,
    lastError: 'viejo',
    nextRetryAt: new Date(base + 600000).toISOString(),
    lastAttemptAt: new Date(base - 3 * 60000).toISOString()
  });

  env.fetchCtl.setHandler(async function (url, options) {
    if (options.method === 'PUT') {
      return new env.Response({ id: 21, sku: 'SU', name: 'U', price: 1, stock: 1 });
    }
    throw new Error('CREATE no debio reintentarse, metodo: ' + options.method);
  });

  const result = await env.Sync.syncNow('r2', { refresh: false });
  assert.equal(result.failed, 0);
  mutation = await env.IDB.getMutationByIdempotencyKey('c-key');
  assert.equal(mutation.status, 'error', 'CREATE abandonado pasa a error sin reintento');
  assert.match(mutation.lastError, /incierto|no se reintenta/i);
  product = await env.IDB.getProduct('lc');
  assert.equal(product.syncStatus, 'error');
  assert.match(product.lastError, /incierto|no se reintenta/i);
  assert.equal(env.fetchCtl.calls.filter(function (c) { return c.method === 'POST'; }).length, 0,
    'no debe enviarse ningun CREATE tras la recuperacion');
});

test('B1 (parcial, sin DOM): getAllProducts ordena por updatedAt con localId UUID', async function () {
  const env = await createEnvironment();
  const ids = [env.uuid(), env.uuid(), env.uuid()];
  for (let i = 0; i < 3; i++) {
    env.clock.advance(1000);
    await env.IDB.putProduct({
      localId: ids[i], sku: 'B' + i, serverId: 100 + i,
      name: 'P' + i, price: 1, stock: 1, syncStatus: 'synced'
    });
  }
  const all = await env.IDB.getAllProducts();
  assert.deepEqual(all.map(function (p) { return p.localId; }), [ids[2], ids[1], ids[0]]);
  assert.ok(all.every(function (p) { return Number.isFinite(new Date(p.updatedAt).getTime()); }),
    'updatedAt debe ser una fecha valida (sin NaN) aunque el localId sea UUID');
});

test('B3: fallback local sin offset devuelve pagina 0 y datos desde el inicio', async function () {
  const env = await createEnvironment({ online: false });
  for (let i = 0; i < 3; i++) {
    await env.IDB.putProduct({
      localId: 'b' + i, sku: 'B' + i, name: 'P' + i,
      price: 1, stock: 1, syncStatus: 'pending'
    });
  }
  const page = await env.Products.fetchProducts('', { includeLocal: true });
  assert.equal(page.source, 'cache');
  assert.equal(page.offline, true);
  assert.equal(page.page, 0);
  assert.equal(page.size, 24);
  assert.equal(page.totalElements, 3);
  assert.equal(page.content.length, 3);
  assert.ok(page.content.every(function (p) { return p.id && !String(p.id).includes('NaN'); }));
});

test('Ventas: fetchProducts offline con includeLocal devuelve productos locales rapido', async function () {
  const env = await createEnvironment({ online: false });
  await env.IDB.putProduct({
    localId: 'loc1', sku: 'LOC-1', name: 'Producto local',
    price: 100, stock: 5, syncStatus: 'synced'
  });

  const t0 = Date.now();
  const page = await env.Products.fetchProducts('', { includeLocal: true });
  const ms = Date.now() - t0;

  assert.equal(page.source, 'cache');
  assert.equal(page.offline, true);
  assert.equal(page.totalElements, 1);
  assert.equal(page.content.length, 1);
  assert.equal(page.content[0].name, 'Producto local');
  assert.ok(ms < 5000, 'debe devolver productos locales sin esperar al timeout de red (' + ms + ' ms)');
});

test('Ventas: fetchProducts con timeout de red y includeLocal recupera desde IndexedDB', async function () {
  const env = await createEnvironment({ online: true });
  await env.IDB.putProduct({
    localId: 'loc2', sku: 'LOC-2', name: 'OtroProducto',
    price: 50, stock: 2, syncStatus: 'synced'
  });

  // Simular que el backend falla (timeout / red cortada): el handler rechaza de
  // inmediato, igual que haría el AbortController al agotarse NETWORK_TIMEOUT.
  env.fetchCtl.setHandler(async function () {
    const err = new Error('The operation timed out.');
    err.name = 'AbortError';
    throw err;
  });

  const t0 = Date.now();
  const page = await env.Products.fetchProducts('Otro', { includeLocal: true });
  const ms = Date.now() - t0;

  assert.equal(page.source, 'cache');
  assert.equal(page.offline, true);
  assert.equal(page.totalElements, 1);
  assert.equal(page.content[0].name, 'OtroProducto');
  assert.ok(page.networkError, 'debe exponer el error de red');
  assert.ok(ms < 5000, 'no debe esperar al timeout completo (' + ms + ' ms)');
});

test('Ventas: fetchProducts sin includeLocal sigue lanzando error cuando falla la red', async function () {
  const env = await createEnvironment({ online: true });
  env.fetchCtl.setHandler(async function () {
    throw new Error('TipoError: fallo de red');
  });

  let threw = false;
  try {
    await env.Products.fetchProducts('', { includeLocal: false });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true, 'modulos sin includeLocal deben recibir el error de red');
});

test('Ventas: fetchProducts online con respuesta valida conserva carga normal', async function () {
  const env = await createEnvironment({ online: true });
  await env.IDB.putProduct({
    localId: 'loc3', sku: 'LOC-3', name: 'Solo local',
    price: 10, stock: 1, syncStatus: 'synced'
  });
  env.fetchCtl.setHandler(async function () {
    return new FakeResponse(JSON.stringify({
      content: [{ id: 1, sku: 'SVR-1', name: 'Servidor', price: 200, stock: 9 }],
      totalElements: 1
    }), { status: 200 });
  });

  const page = await env.Products.fetchProducts('', { includeLocal: true });
  assert.equal(page.source, 'network');
  assert.equal(page.offline, false);
  assert.equal(page.networkError, null);
  assert.equal(page.content.length, 1);
  // includeLocal:true devuelve el contenido de IndexedDB (mantiene el comportamiento original).
  assert.equal(page.content[0].name, 'Solo local');
});

test('Ventas: productos pendientes de sincronizacion se conservan en el fallback local', async function () {
  const env = await createEnvironment({ online: false });
  await env.IDB.putProduct({
    localId: 'pend1', sku: 'PEND-1', name: 'Pendiente',
    price: 5, stock: 1, syncStatus: 'pending', lastError: null
  });
  await env.IDB.upsertMutation({
    entity: 'product', operation: 'update', localId: 'pend1',
    idempotencyKey: 'product-update-pend1-1', payload: { stock: 2 }
  });

  const page = await env.Products.fetchProducts('Pendiente', { includeLocal: true });
  assert.equal(page.totalElements, 1);
  assert.equal(page.content[0].syncStatus, 'pending');
  assert.equal(page.content[0].name, 'Pendiente');
});

test('Inventario: se elimina un producto no sincronizado con sus mutaciones pendientes', async function () {
  const env = await createEnvironment({ online: false });

  await env.IDB.putProduct({
    localId: 'borr1', sku: 'BORR-1', name: 'Borrador',
    price: 10, stock: 1, syncStatus: 'pending', serverId: null
  });
  await env.IDB.upsertMutation({
    entity: 'product', operation: 'create', localId: 'borr1',
    idempotencyKey: 'product-create-borr1', payload: { sku: 'BORR-1', nombre: 'Borrador' }
  });

  const res = await env.Products.deleteProduct('borr1');

  assert.equal(res.deleted, true, 'se confirma el borrado');
  assert.equal(res.localOnly, true, 'se resuelve solo en local, sin llamada al servidor');

  const saved = await env.IDB.getProduct('borr1');
  assert.ok(!saved, 'el producto deja de existir en IndexedDB');

  const mutations = await env.IDB.getMutationsByLocalId('borr1');
  assert.equal(mutations.length, 0, 'las mutaciones pendientes se eliminan para no re-crear el producto');

  const deleteCalls = (env.fetchCtl.calls || []).filter(function (call) {
    return String(call.url || call).indexOf('/api/products/') >= 0
      && String(call.method || (call.options && call.options.method) || '').toUpperCase() === 'DELETE';
  });
  assert.equal(deleteCalls.length, 0, 'no se llama al servidor para un producto no sincronizado');
});

test('Stats: mes incluye el ultimo dia y excluye PENDIENTE/ANULADO', function () {
  const period = StatsCalc.buildPeriod({ mode: 'month', year: 2026, month: 2 });
  assert.equal(period.from, '2026-02-01T00:00:00');
  assert.equal(period.to, '2026-02-28T23:59:59');

  const stats = StatsCalc.buildStats({
    kpis: { revenue: 300, profit: 120, avgTicket: 150 },
    sales: [
      { id: 1, status: 'PAGADO', total: 100, soldAt: '2026-02-01T10:00:00' },
      { id: 2, status: 'ENVIADO', total: 200, soldAt: '2026-02-28T23:59:59' },
      { id: 3, status: 'PENDIENTE', total: 50, soldAt: '2026-02-10T10:00:00' },
      { id: 4, status: 'ANULADO', total: 70, soldAt: '2026-02-11T10:00:00' }
    ]
  }, period);

  assert.equal(stats.complete, true);
  assert.equal(stats.revenue, 300);
  assert.equal(stats.salesCount, 2);
  assert.equal(stats.avgTicket, 150);
  assert.equal(stats.series.length, 28, 'febrero 2026 tiene 28 dias');
  assert.equal(stats.series[0].value, 100);
  assert.equal(stats.series[27].value, 200, 'la venta de las 23:59:59 del ultimo dia debe contar');
});

test('Stats: rango de fechas usa fin de dia y detecta duplicados', function () {
  const period = StatsCalc.buildPeriod({ mode: 'range', from: '2026-01-01', to: '2026-01-31' });
  assert.equal(period.from, '2026-01-01T00:00:00');
  assert.equal(period.to, '2026-01-31T23:59:59');
  assert.equal(period.bucket, 'day');

  const stats = StatsCalc.buildStats({
    kpis: { revenue: 100, profit: 10, avgTicket: 50 },
    sales: [
      { id: 9, status: 'PAGADO', total: 100, soldAt: '2026-01-31T20:00:00' },
      { id: 9, status: 'PAGADO', total: 100, soldAt: '2026-01-31T20:00:00' }
    ]
  }, period);

  assert.equal(stats.revenue, 100, 'la venta duplicada no debe sumarse dos veces');
  assert.equal(stats.salesCount, 1);
  assert.equal(stats.complete, false);
  assert.match(stats.issues.join(' '), /duplicadas/);
});

test('Stats: si kpis.revenue no coincide con sales[], no se marca como completo', function () {
  const period = StatsCalc.buildPeriod({ mode: 'year', year: 2026 });
  const stats = StatsCalc.buildStats({
    kpis: { revenue: 999, profit: 0, avgTicket: 0 },
    sales: [
      { id: 1, status: 'PAGADO', total: 100, soldAt: '2026-05-01T10:00:00' }
    ]
  }, period);

  assert.equal(stats.complete, false);
  assert.match(stats.issues.join(' '), /no coincide con kpis.revenue/);
  const snapshot = StatsCalc.toSnapshot(period, stats);
  assert.equal(snapshot.complete, false);
});

test('IDB v2: stats guarda, lista y borra sin tocar productos', async function () {
  const env = await createEnvironment();
  assert.equal(env.IDB.STORES.STATS, 'stats');

  await env.IDB.putProduct({
    localId: 'keep', sku: 'KEEP', serverId: 77, name: 'Producto',
    price: 1, stock: 1, syncStatus: 'synced'
  });

  await env.IDB.putStatsSnapshot({
    key: 'year-2026', type: 'year', label: 'Año 2026',
    revenue: 300, salesCount: 2, avgTicket: 150,
    series: [{ label: 'Ene', value: 300 }], complete: true, issues: []
  });
  env.clock.advance(1000);
  await env.IDB.putStatsSnapshot({
    key: 'month-2026-11', type: 'month', label: 'Noviembre 2026',
    revenue: 100, salesCount: 1, avgTicket: 100,
    series: [{ label: '1', value: 100 }], complete: true, issues: []
  });

  const stored = await env.IDB.getStatsSnapshot('year-2026');
  assert.equal(stored.revenue, 300);
  assert.ok(stored.updatedAt, 'debe guardar updatedAt');

  const all = await env.IDB.getAllStatsSnapshots();
  assert.equal(all.length, 2);
  assert.equal(all[0].key, 'month-2026-11', 'ordena por updatedAt descendente');

  assert.equal(await env.IDB.deleteStatsSnapshot('year-2026'), true);
  assert.equal(await env.IDB.getStatsSnapshot('year-2026'), null);
  assert.equal((await env.IDB.getAllStatsSnapshots()).length, 1);

  const product = await env.IDB.getProduct('keep');
  assert.equal(product.name, 'Producto', 'el producto debe conservarse');
  assert.equal(product.serverId, 77);
});

test('IDB v2: actualiza una base v1 conservando products/mutations/meta', async function () {
  const fake = new FakeIndexedDB();

  await new Promise(function (resolve, reject) {
    const req = fake.open('AnimeStockDB', 1);
    req.onupgradeneeded = function (event) {
      const db = event.target.result;
      const products = db.createObjectStore('products', { keyPath: 'localId' });
      products.createIndex('by_server_id', 'serverId', { unique: true });
      products.createIndex('by_sku', 'sku', { unique: true });
      products.createIndex('by_status', 'syncStatus');
      products.createIndex('by_updated_at', 'updatedAt');

      const mutations = db.createObjectStore('mutations', { keyPath: 'id', autoIncrement: true });
      mutations.createIndex('by_entity_op', ['entity', 'operation']);
      mutations.createIndex('by_status', 'status');
      mutations.createIndex('by_local_id', 'localId');
      mutations.createIndex('by_idempotency_key', 'idempotencyKey', { unique: true });

      db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  }).then(function (db) {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(['products', 'meta'], 'readwrite');
      tx.objectStore('products').put({
        localId: 'legacy', sku: 'LEGACY', serverId: 5, name: 'Viejo',
        price: 1, stock: 1, syncStatus: 'synced', updatedAt: '2025-01-01T00:00:00.000Z'
      });
      tx.objectStore('meta').put({ key: 'lastSync', value: '2025-01-01T00:00:00.000Z' });
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  });

  const env = await createEnvironment({ indexedDB: fake });

  const product = await env.IDB.getProduct('legacy');
  assert.ok(product, 'el producto de v1 debe seguir existiendo');
  assert.equal(product.name, 'Viejo');
  assert.equal(await env.IDB.getMeta('lastSync'), '2025-01-01T00:00:00.000Z');

  await env.IDB.putStatsSnapshot({
    key: 'year-2026', type: 'year', revenue: 1, salesCount: 1,
    avgTicket: 1, series: [], complete: true, issues: []
  });
  assert.equal((await env.IDB.getStatsSnapshot('year-2026')).revenue, 1);
});
