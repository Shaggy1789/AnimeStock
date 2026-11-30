'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEnvironment } = require('./harness');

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
