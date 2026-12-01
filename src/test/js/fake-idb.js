'use strict';

function clone(value) {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function indexKey(value, keyPath) {
  if (!value) return undefined;
  if (Array.isArray(keyPath)) {
    return JSON.stringify(keyPath.map(function (k) {
      return value[k] === undefined ? null : value[k];
    }));
  }
  return value[keyPath];
}

function sameKey(a, b) { return a === b; }

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
  }
}

class FakeIndex {
  constructor(store, name, keyPath, unique) {
    this.store = store;
    this.name = name;
    this.keyPath = keyPath;
    this.unique = !!unique;
  }
  get(key) {
    return this.store._enqueue(function () {
      const list = this.store._all();
      for (let i = 0; i < list.length; i++) {
        if (sameKey(indexKey(list[i], this.keyPath), key)) return clone(list[i]);
      }
      return undefined;
    }.bind(this));
  }
  getAll(key) {
    return this.store._enqueue(function () {
      const list = this.store._all();
      if (key === undefined) return list.map(clone);
      return list.filter(function (record) {
        return sameKey(indexKey(record, this.keyPath), key);
      }.bind(this)).map(clone);
    }.bind(this));
  }
}

class FakeObjectStore {
  constructor(db, name, tx) {
    this.db = db;
    this.name = name;
    this.tx = tx;
    this.keyPath = db.meta.get(name).keyPath;
    this.autoIncrement = db.meta.get(name).autoIncrement;
  }
  _map() { return this.db.tables.get(this.name); }
  _all() { return Array.from(this._map().values()); }
  _enqueue(fn) { return this.tx._enqueue(fn); }
  get indexNames() {
    const meta = this.db.meta.get(this.name);
    return {
      contains: function (indexName) { return meta.indexes.has(indexName); }
    };
  }
  _indexError(text) {
    const e = new Error(text);
    e.name = 'ConstraintError';
    return e;
  }
  _dataError(text) {
    const e = new Error(text);
    e.name = 'DataError';
    return e;
  }
  _nextKey() {
    const key = this.db.counters.get(this.name);
    this.db.counters.set(this.name, key + 1);
    return key;
  }
  _checkUnique(record, primaryKey) {
    const indexes = this.db.meta.get(this.name).indexes;
    indexes.forEach(function (idx) {
      if (!idx.unique) return;
      const value = indexKey(record, idx.keyPath);
      if (value === undefined || value === null) return;
      this._map().forEach(function (other, key) {
        if (sameKey(key, primaryKey)) return;
        if (sameKey(indexKey(other, idx.keyPath), value)) {
          throw this._indexError('ConstraintError: indice unico ' + idx.name);
        }
      }.bind(this));
    }.bind(this));
  }
  put(value) {
    return this._enqueue(function () {
      const record = clone(value);
      let key = record[this.keyPath];
      if (key === undefined || key === null) {
        if (!this.autoIncrement) throw this._dataError('DataError: falta clave primaria');
        key = this._nextKey();
        record[this.keyPath] = key;
      }
      this._checkUnique(record, key);
      this._map().set(key, clone(record));
      return key;
    }.bind(this));
  }
  add(value) {
    return this._enqueue(function () {
      const record = clone(value);
      let key = record[this.keyPath];
      if (key === undefined || key === null) {
        if (!this.autoIncrement) throw this._dataError('DataError: falta clave primaria');
        key = this._nextKey();
        record[this.keyPath] = key;
      }
      if (this._map().has(key)) throw this._indexError('ConstraintError: clave duplicada');
      this._checkUnique(record, key);
      this._map().set(key, clone(record));
      return key;
    }.bind(this));
  }
  get(key) {
    return this._enqueue(function () {
      return clone(this._map().get(key));
    }.bind(this));
  }
  getAll() {
    return this._enqueue(function () {
      return this._all().map(clone);
    }.bind(this));
  }
  delete(key) {
    return this._enqueue(function () {
      this._map().delete(key);
      return undefined;
    }.bind(this));
  }
  index(name) {
    const def = this.db.meta.get(this.name).indexes.get(name);
    if (!def) throw new Error('IndexNotFound: ' + name);
    return new FakeIndex(this, name, def.keyPath, def.unique);
  }
  createIndex(name, keyPath, options) {
    this.db.meta.get(this.name).indexes.set(name, {
      name: name,
      keyPath: keyPath,
      unique: !!(options && options.unique)
    });
    return { name: name };
  }
}

class FakeTransaction {
  constructor(db, names, mode) {
    this.db = db;
    this.mode = mode;
    this.storeNames = names === '*'
      ? Array.from(db.tables.keys())
      : (Array.isArray(names) ? names.slice() : [names]);
    this.error = null;
    this.aborted = false;
    this.finished = false;
    this.queue = [];
    this.scheduled = false;
    this.pumping = false;
    this.snapshots = {};
    this.listeners = { error: [] };
    for (let i = 0; i < this.storeNames.length; i++) {
      const name = this.storeNames[i];
      this.snapshots[name] = clone(Array.from(db.tables.get(name).entries()));
    }
  }
  addEventListener(type, handler) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(handler);
  }
  objectStore(name) {
    if (this.storeNames.indexOf(name) === -1) {
      throw new Error('Store no incluido en la transaccion: ' + name);
    }
    return new FakeObjectStore(this.db, name, this);
  }
  _enqueue(fn) {
    const req = new FakeRequest();
    this.queue.push({ fn: fn, req: req });
    this._schedule();
    return req;
  }
  _schedule() {
    if (this.scheduled || this.pumping || this.finished || this.aborted) return;
    this.scheduled = true;
    queueMicrotask(function () {
      this.scheduled = false;
      this._pump();
    }.bind(this));
  }
  _rollback() {
    Object.keys(this.snapshots).forEach(function (name) {
      const map = this.db.tables.get(name);
      map.clear();
      this.snapshots[name].forEach(function (entry) {
        map.set(entry[0], clone(entry[1]));
      });
    }.bind(this));
  }
  _pump() {
    if (this.finished || this.aborted) return;
    this.pumping = true;
    while (this.queue.length) {
      const item = this.queue.shift();
      try {
        item.req.result = item.fn();
        if (item.req.onsuccess) item.req.onsuccess({ target: item.req });
      } catch (error) {
        item.req.error = error;
        if (item.req.onerror) item.req.onerror({ target: item.req });
        // Edge deja tx.error en null cuando falla una solicitud individual;
        // el error real se propaga al listener de la transaccion.
        this.error = error.name === 'ConstraintError' ? null : error;
        (this.listeners.error || []).forEach(function (handler) {
          try { handler({ target: item.req }); } catch (listenerError) { /* noop */ }
        });
        if (this.onerror) {
          try { this.onerror({ target: this }); } catch (handlerError) { /* noop */ }
        }
        this.aborted = true;
        break;
      }
    }
    this.pumping = false;
    if (this.aborted) {
      this._rollback();
      if (this.onabort) this.onabort({ target: this });
      return;
    }
    this.finished = true;
    if (this.oncomplete) this.oncomplete({ target: this });
  }
}

class FakeDatabase {
  constructor(name, version) {
    this.name = name;
    this.version = version;
    this.tables = new Map();
    this.meta = new Map();
    this.counters = new Map();
    const db = this;
    this.objectStoreNames = {
      contains: function (storeName) { return db.tables.has(storeName); }
    };
  }
  createObjectStore(name, options) {
    const opts = options || {};
    this.tables.set(name, new Map());
    this.meta.set(name, {
      keyPath: opts.keyPath,
      autoIncrement: !!opts.autoIncrement,
      indexes: new Map()
    });
    this.counters.set(name, 1);
    const meta = this.meta.get(name);
    return {
      indexNames: {
        contains: function (indexName) { return meta.indexes.has(indexName); }
      },
      createIndex: function (indexName, keyPath, indexOptions) {
        meta.indexes.set(indexName, {
          name: indexName,
          keyPath: keyPath,
          unique: !!(indexOptions && indexOptions.unique)
        });
      }
    };
  }
  transaction(names, mode) {
    return new FakeTransaction(this, names, mode || 'readonly');
  }
}

class FakeIndexedDB {
  constructor() { this.databases = new Map(); }
  open(name, version) {
    const req = new FakeRequest();
    const self = this;
    queueMicrotask(function () {
      let db = self.databases.get(name);
      let upgraded = false;
      const requestedVersion = version || 1;
      if (!db) {
        db = new FakeDatabase(name, requestedVersion);
        self.databases.set(name, db);
        upgraded = true;
      } else if (requestedVersion > db.version) {
        db.version = requestedVersion;
        upgraded = true;
      }
      if (upgraded) {
        const tx = new FakeTransaction(db, '*', 'versionchange');
        if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: db, transaction: tx } });
        tx.finished = true;
        if (tx.oncomplete) tx.oncomplete({ target: tx });
      }
      req.result = db;
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  }
  deleteDatabase(name) {
    const req = new FakeRequest();
    const self = this;
    queueMicrotask(function () {
      self.databases.delete(name);
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  }
}

module.exports = { FakeIndexedDB, FakeRequest, FakeTransaction };
