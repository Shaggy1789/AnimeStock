'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { FakeIndexedDB } = require('./fake-idb');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const STATIC = path.join(ROOT, 'src', 'main', 'resources', 'static');
const JS = path.join(STATIC, 'js');

class FakeResponse {
  constructor(body, init) {
    const options = init || {};
    this.status = options.status === undefined ? 200 : options.status;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = options.headers || {};
    this._body = body;
  }
  async json() {
    if (typeof this._body === 'string') return JSON.parse(this._body);
    return this._body;
  }
  async text() {
    if (typeof this._body === 'string') return this._body;
    return JSON.stringify(this._body);
  }
  clone() {
    return new FakeResponse(this._body, { status: this.status, headers: this.headers });
  }
}

function makeLogger() {
  const logs = { log: [], warn: [], error: [] };
  const logger = {
    log: function () { logs.log.push(Array.from(arguments).join(' ')); },
    warn: function () { logs.warn.push(Array.from(arguments).join(' ')); },
    error: function () { logs.error.push(Array.from(arguments).join(' ')); }
  };
  return { logger, logs };
}

function makeEvents() {
  const listeners = new Map();
  return {
    addEventListener: function (type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: function (type, fn) {
      const arr = listeners.get(type) || [];
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent: function (event) {
      (listeners.get(event.type) || []).slice().forEach(function (fn) { fn(event); });
      return true;
    },
    listeners: listeners
  };
}

function makeClock(initialNow) {
  const state = { now: initialNow === undefined ? 1700000000000 : initialNow };
  const timers = new Map();
  let seq = 0;
  return {
    now: function () { return state.now; },
    setTimeout: function (fn, ms) {
      const id = ++seq;
      timers.set(id, { fn: fn, due: state.now + Number(ms || 0), interval: null });
      return id;
    },
    clearTimeout: function (id) { timers.delete(id); },
    setInterval: function (fn, ms) {
      const id = ++seq;
      const period = Number(ms || 0);
      timers.set(id, { fn: fn, due: state.now + period, interval: period });
      return id;
    },
    clearInterval: function (id) { timers.delete(id); },
    advance: function (ms) {
      state.now += Number(ms || 0);
      let guard = 0;
      while (guard++ < 1000) {
        let dueId = null;
        let dueAt = Infinity;
        timers.forEach(function (timer, id) {
          if (timer.due <= state.now && timer.due < dueAt) {
            dueAt = timer.due;
            dueId = id;
          }
        });
        if (dueId === null) break;
        const timer = timers.get(dueId);
        if (timer.interval !== null) timer.due = state.now + timer.interval;
        else timers.delete(dueId);
        timer.fn();
      }
    },
    pendingCount: function () { return timers.size; }
  };
}

function makeDate(clock, RealDate) {
  class FakeDate extends RealDate {
    constructor() {
      if (arguments.length === 0) super(clock.now());
      else super(...arguments);
    }
    static now() { return clock.now(); }
  }
  return FakeDate;
}

function makeFetch() {
  const calls = [];
  let handler = async function () {
    throw new Error('fetch no configurado en esta prueba');
  };
  return {
    calls: calls,
    setHandler: function (fn) { handler = fn; },
    fetch: async function (url, options) {
      const record = {
        url: String(url),
        method: (options && options.method) || 'GET',
        headers: options && options.headers,
        body: options && options.body
      };
      calls.push(record);
      return handler(url, options, record);
    }
  };
}

class FakeCustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init && init.detail;
  }
}

function loadRealFiles(sandbox, filenames) {
  filenames.forEach(function (file) {
    const code = fs.readFileSync(path.join(JS, file), 'utf8');
    vm.runInContext(code, sandbox, { filename: file });
  });
}

async function createEnvironment(options) {
  const opts = options || {};
  const clock = makeClock(opts.now);
  const events = makeEvents();
  const fetchCtl = makeFetch();
  const logBundle = makeLogger();
  let uuidCounter = 0;
  const uuid = function () {
    uuidCounter++;
    return '00000000-0000-4000-8000-' + String(uuidCounter).padStart(12, '0');
  };

  const documentStub = {
    readyState: 'loading',
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener
  };

  const sandbox = {
    indexedDB: opts.indexedDB || new FakeIndexedDB(),
    document: documentStub,
    navigator: { onLine: opts.online !== false },
    CustomEvent: FakeCustomEvent,
    addEventListener: events.addEventListener,
    removeEventListener: events.removeEventListener,
    dispatchEvent: events.dispatchEvent,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Date: makeDate(clock, Date),
    fetch: fetchCtl.fetch,
    AbortController: AbortController,
    URL: URL,
    URLSearchParams: URLSearchParams,
    Response: FakeResponse,
    crypto: { randomUUID: uuid },
    console: logBundle.logger
  };

  vm.createContext(sandbox);
  loadRealFiles(sandbox, ['indexeddb.js', 'offline-products.js', 'sync-engine.js']);

  return {
    sandbox: sandbox,
    IDB: sandbox.AnimeStockIDB,
    Products: sandbox.AnimeStockProducts,
    Sync: sandbox.AnimeStockSync,
    clock: clock,
    events: events,
    fetchCtl: fetchCtl,
    logs: logBundle.logs,
    uuid: uuid,
    Response: FakeResponse
  };
}

function createSwEnvironment(options) {
  const opts = options || {};
  const origin = opts.origin || 'https://tienda.test';
  const handlers = {};
  const waitUntilCalls = [];
  const selfStub = {
    location: { origin: origin },
    addEventListener: function (type, fn) {
      if (!handlers[type]) handlers[type] = [];
      handlers[type].push(fn);
    },
    skipWaiting: function () { return Promise.resolve(); },
    clients: { claim: function () { return Promise.resolve(); } }
  };
  function cacheKey(request) {
    const raw = request && request.url !== undefined ? request.url : request;
    try {
      return new URL(String(raw), origin).href;
    } catch (error) {
      return String(raw);
    }
  }
  const cacheMap = new Map();
  const cache = {
    add: async function (request) {
      cacheMap.set(cacheKey(request), new FakeResponse('cached', { status: 200 }));
    },
    addAll: async function () {},
    put: async function (request, response) { cacheMap.set(cacheKey(request), response); },
    match: async function (request) { return cacheMap.get(cacheKey(request)); }
  };
  const caches = {
    open: async function () { return cache; },
    keys: async function () { return ['animestock-v13']; },
    delete: async function () { return true; },
    match: async function (request) { return cacheMap.get(cacheKey(request)); }
  };
  const fetchCtl = makeFetch();
  const logBundle = makeLogger();
  const sandbox = {
    self: selfStub,
    caches: caches,
    fetch: fetchCtl.fetch,
    URL: URL,
    Response: FakeResponse,
    console: logBundle.logger
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(STATIC, 'sw.js'), 'utf8');
  vm.runInContext(code, sandbox, { filename: 'sw.js' });

  return {
    sandbox: sandbox,
    handlers: handlers,
    cacheMap: cacheMap,
    fetchCtl: fetchCtl,
    waitUntilCalls: waitUntilCalls,
    logs: logBundle.logs,
    triggerFetch: function (request) {
      let promise = null;
      const event = {
        request: request,
        respondWith: function (p) { promise = p; },
        waitUntil: function (p) { waitUntilCalls.push(p); }
      };
      (handlers.fetch || []).forEach(function (fn) { fn(event); });
      return promise;
    },
    triggerInstall: function () {
      const waits = [];
      const event = {
        waitUntil: function (p) { waits.push(p); }
      };
      (handlers.install || []).forEach(function (fn) { fn(event); });
      return Promise.all(waits);
    },
    triggerActivate: function () {
      const waits = [];
      const event = {
        waitUntil: function (p) { waits.push(p); }
      };
      (handlers.activate || []).forEach(function (fn) { fn(event); });
      return Promise.all(waits);
    }
  };
}

module.exports = {
  createEnvironment,
  createSwEnvironment,
  FakeResponse,
  loadRealFiles,
  STATIC,
  JS
};
