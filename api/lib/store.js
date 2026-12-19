// A tiny key-value + list store. Upstash Redis in production; an in-memory
// map when no Redis is configured (tests and local runs only - it forgets
// everything when the process exits, so it refuses to run on Vercel).

import { Redis } from "@upstash/redis";

class MemoryStore {
  constructor() {
    this.kv = new Map();
    this.exp = new Map();
  }
  _alive(k) {
    const e = this.exp.get(k);
    if (e && e < Date.now()) {
      this.kv.delete(k);
      this.exp.delete(k);
    }
    return this.kv.has(k);
  }
  async get(k) { return this._alive(k) ? structuredClone(this.kv.get(k)) : null; }
  async set(k, v, opts = {}) {
    this.kv.set(k, structuredClone(v));
    if (opts.ex) this.exp.set(k, Date.now() + opts.ex * 1000);
    else this.exp.delete(k);
  }
  async del(k) { this.kv.delete(k); this.exp.delete(k); }
  async incrEx(k, seconds) {
    const n = ((this._alive(k) && this.kv.get(k)) || 0) + 1;
    const keepExp = this.exp.get(k);
    this.kv.set(k, n);
    this.exp.set(k, keepExp || Date.now() + seconds * 1000);
    return n;
  }
  _list(k) {
    if (!this._alive(k)) this.kv.set(k, []);
    return this.kv.get(k);
  }
  async lpush(k, v) { return this._list(k).unshift(v); }
  async rpop(k) { return this._list(k).pop() ?? null; }
  async lindex(k, i) {
    const l = this._list(k);
    return (i < 0 ? l[l.length + i] : l[i]) ?? null;
  }
  async lrange(k, a, b) {
    const l = this._list(k);
    return l.slice(a, b < 0 ? l.length + b + 1 : b + 1);
  }
  async lrem(k, v) {
    const l = this._list(k);
    const before = l.length;
    this.kv.set(k, l.filter((x) => x !== v));
    return before - this.kv.get(k).length;
  }
  async ltrim(k, a, b) { this.kv.set(k, await this.lrange(k, a, b)); }
  async llen(k) { return this._list(k).length; }
  async sadd(k, v) { const s = new Set(this._list(k)); s.add(v); this.kv.set(k, [...s]); }
  async srem(k, v) { await this.lrem(k, v); }
  async smembers(k) { return [...this._list(k)]; }
}

class RedisStore {
  constructor(url, token) {
    this.r = new Redis({ url, token });
  }
  async get(k) { return this.r.get(k); }
  async set(k, v, opts = {}) { return opts.ex ? this.r.set(k, v, { ex: opts.ex }) : this.r.set(k, v); }
  async del(k) { return this.r.del(k); }
  async incrEx(k, seconds) {
    const n = await this.r.incr(k);
    if (n === 1) await this.r.expire(k, seconds);
    return n;
  }
  async lpush(k, v) { return this.r.lpush(k, v); }
  async rpop(k) { return this.r.rpop(k); }
  async lindex(k, i) { return this.r.lindex(k, i); }
  async lrange(k, a, b) { return this.r.lrange(k, a, b); }
  async lrem(k, v) { return this.r.lrem(k, 0, v); }
  async ltrim(k, a, b) { return this.r.ltrim(k, a, b); }
  async llen(k) { return this.r.llen(k); }
  async sadd(k, v) { return this.r.sadd(k, v); }
  async srem(k, v) { return this.r.srem(k, v); }
  async smembers(k) { return this.r.smembers(k); }
}

let store;

export function getStore() {
  if (store) return store;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    store = new RedisStore(url, token);
  } else if (process.env.VERCEL) {
    throw new Error("No Redis configured: connect an Upstash Redis store to this Vercel project");
  } else {
    store = new MemoryStore();
  }
  return store;
}

export function resetMemoryStore() {
  store = new MemoryStore();
  return store;
}
