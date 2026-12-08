// Post stores. FileStore for local runs, BlobStore for the hosted feed on Vercel (free tier).
const fs = require("fs");

class MemoryStore { constructor() { this.rows = []; } async load() { return this.rows.slice(); } async append(r) { this.rows.push(r); } }

class FileStore {
  constructor(file) { this.file = file; }
  async load() { if (!fs.existsSync(this.file)) return []; return fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
  async append(r) { fs.appendFileSync(this.file, JSON.stringify(r) + "\n"); }
}

class BlobStore {
  // One immutable JSON blob per post; key sorts by acceptance time so a cold start can rebuild order.
  constructor(prefix = "plaza/posts/") { this.prefix = prefix; this.blob = require("@vercel/blob"); }
  async load() {
    const out = []; let cursor;
    do {
      const page = await this.blob.list({ prefix: this.prefix, cursor, limit: 1000 });
      const recs = await Promise.all(page.blobs.map((b) => fetch(b.url).then((r) => r.json())));
      out.push(...recs); cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out.sort((a, b) => a.receivedAtMs - b.receivedAtMs || (a.id < b.id ? -1 : 1));
  }
  async append(r) {
    const key = `${this.prefix}${String(r.receivedAtMs).padStart(15, "0")}-${r.id}.json`;
    await this.blob.put(key, JSON.stringify(r), { access: "public", addRandomSuffix: false, contentType: "application/json" });
  }
}

module.exports = { MemoryStore, FileStore, BlobStore };
