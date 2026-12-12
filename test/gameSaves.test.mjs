// Сохранения игр клуба: чистая логика без Electron (после npm run build).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const {
  GameSaveSession, matchPart, siteOf, gameUrlKey, isSaveOrigin, parseSave, MAX_SAVE_BYTES,
} = require("../dist/main/gameSaves.js")
require.cache[require.resolve("electron")] ??= { exports: {} }
const { encodeValue, decodeValue, readLocalStorage, restoreLocalStorage, installStorageWatch } = require("../dist/preload/preload.js")

const V1 = "https://v1.games.playgama.net"
const TOP = "https://playgama.com/export/game/foo"
const save = (parts, id = "line") => JSON.stringify({ v: 1, id, parts })

test("сохранения: сайт хоста и адрес игры без query", () => {
  assert.equal(siteOf("v12.games.playgama.net"), "playgama.net")
  assert.equal(siteOf("localhost"), "localhost")
  assert.equal(siteOf("127.0.0.1"), "127.0.0.1")
  assert.equal(gameUrlKey("https://playgama.com/export/game/foo?clid=1#x"), "https://playgama.com/export/game/foo")
  assert.equal(gameUrlKey("about:blank"), null)
})

test("сохранения: часть снимка для origin — тот же, иначе другое первое имя хоста", () => {
  const parts = [
    { origin: "https://playgama.com", ls: {} },
    { origin: "https://cdn.playgama.net", ls: {} },
    { origin: V1, ls: {} },
    { origin: "https://alice.itch.io", ls: {} },
  ]
  assert.equal(matchPart("https://playgama.com", parts).origin, "https://playgama.com")
  assert.equal(matchPart(V1, parts).origin, V1)
  // новая сборка: v2 ← v1, а не cdn
  assert.equal(matchPart("https://v2.games.playgama.net", parts).origin, V1)
  // соседние сервисы и чужие страницы каталога — нет
  assert.equal(matchPart("https://gtm.playgama.com", parts), null)
  assert.equal(matchPart("https://bob.itch.io", parts), null)
  assert.equal(matchPart("https://x.y.games.playgama.net", parts), null)
  assert.equal(matchPart("https://other.itch.zone", parts), null)
  assert.equal(matchPart("http://v2.games.playgama.net", parts), null, "другая схема")
  assert.equal(matchPart("https://v2.games.playgama.net:8443", parts), null, "другой порт")
})

test("сохранения: чьё хранилище сохраняем — каталоги клуба и сайт верхнего фрейма", () => {
  assert.ok(isSaveOrigin(V1, TOP))
  assert.ok(isSaveOrigin("https://html-classic.itch.zone", TOP))
  assert.ok(isSaveOrigin("https://static.mygame.com", "https://mygame.com/play"))
  assert.ok(!isSaveOrigin("https://googleads.g.doubleclick.net", TOP))
  assert.ok(!isSaveOrigin("null", TOP))
  assert.ok(!isSaveOrigin(undefined, TOP))
})

test("сохранения: чужая или битая строка — подкладывать нечего", () => {
  assert.equal(parseSave(null), null)
  assert.equal(parseSave("{"), null)
  assert.equal(parseSave(JSON.stringify({ v: 2, parts: [] })), null)
  const p = parseSave(save([{ origin: "https://a.itch.zone:443", ls: { k: "v", bad: 1 } }, { origin: "file:///x", ls: {} }]))
  assert.deepEqual(p, { v: 1, id: "line", parts: [{ origin: "https://a.itch.zone", ls: { k: "v" } }] })
})

test("сохранения: подложить один раз на origin, новая сборка вытесняет старую часть", () => {
  const data = save([
    { origin: "https://playgama.com", ls: { w: "1" } },
    { origin: V1, ls: { n: "3" }, idb: [{ name: "db", version: 1, stores: [] }] },
  ])
  const s = new GameSaveSession({ game: "g", url: TOP, data })
  assert.ok(s.matchesUrl(TOP + "?clid=5"))
  assert.ok(!s.matchesUrl(TOP + "?clid=5", true))
  const job = s.attach("https://v2.games.playgama.net")
  assert.deepEqual(job.part.ls, { n: "3" })
  assert.equal(job.part.origin, "https://v2.games.playgama.net")
  assert.equal(job.wipe, false)
  assert.deepEqual(s.attach("https://v2.games.playgama.net"), { wipe: false, part: null }, "вторая загрузка — ничего")
  // Ничего не поменялось — снимок равен тому, что у сайта, кроме переезда части.
  const first = s.snapshot()
  assert.equal(first.kind, "ok")
  assert.deepEqual(JSON.parse(first.data).parts.map((p) => p.origin), ["https://playgama.com", "https://v2.games.playgama.net"])
  assert.equal(s.snapshot().kind, "unchanged")
  // Фрейм прислал localStorage без IndexedDB (не перечитывал) — база остаётся прежней.
  s.update("https://v2.games.playgama.net", { ls: { n: "4" } })
  const next = JSON.parse(s.snapshot().data)
  assert.equal(next.id, "line")
  assert.deepEqual(next.parts[1], { origin: "https://v2.games.playgama.net", ls: { n: "4" }, idb: [{ name: "db", version: 1, stores: [] }] })
  // null — не влезла: без неё.
  s.update("https://v2.games.playgama.net", { ls: { n: "4" }, idb: null })
  assert.equal(JSON.parse(s.snapshot().data).parts[1].idb, undefined)
})

test("сохранения: снимок сайта, равный собранному, — не отдаём", () => {
  const data = save([{ origin: V1, ls: { n: "3" } }])
  const s = new GameSaveSession({ game: "g", url: TOP, data })
  s.attach(V1)
  s.update(V1, { ls: { n: "3" } })
  assert.equal(s.snapshot().kind, "unchanged")
})

test("сохранения: wipe — части сайта не подкладываются и не попадают в снимок, линия новая", () => {
  const s = new GameSaveSession({ game: "g", url: TOP, data: null, wipe: true })
  assert.deepEqual(s.attach(V1), { wipe: true, part: null })
  const r = s.snapshot()
  assert.equal(r.kind, "ok")
  const p = JSON.parse(r.data)
  assert.deepEqual(p.parts, [])
  assert.notEqual(p.id, "line")
  const w = new GameSaveSession({ game: "g", url: TOP, data: save([{ origin: "https://x.itch.zone", ls: { a: "1" } }]), wipe: true })
  assert.notEqual(JSON.parse(w.snapshot().data).id, "line")
})

test("сохранения: больше лимита — сначала без IndexedDB, потом не отдаём", () => {
  const s = new GameSaveSession({ game: "g", url: TOP, data: null })
  s.attach(V1)
  const big = "x".repeat(600)
  s.update(V1, { ls: { n: "1" }, idb: [{ name: "db", version: 1, stores: [{ name: "s", keyPath: null, autoIncrement: false, indexes: [], records: [["k", big]] }] }] })
  const r = s.snapshot(400)
  assert.equal(r.kind, "ok")
  assert.equal(r.droppedIdb, true)
  assert.equal(JSON.parse(r.data).parts[0].idb, undefined)
  s.update(V1, { ls: { n: big } })
  assert.equal(s.snapshot(400).kind, "tooBig")
  assert.equal(MAX_SAVE_BYTES, 5 * 1024 * 1024)
})

test("сохранения: подложить не вышло — снимок не затирает сохранение сайта", () => {
  const s = new GameSaveSession({ game: "g", url: TOP, data: save([{ origin: V1, ls: { n: "9" } }]) })
  s.attach(V1)
  s.freeze(V1)
  s.update(V1, { ls: {} })
  assert.equal(s.snapshot().kind, "unchanged")
})

test("сохранения: значения IndexedDB ↔ JSON без потерь", async () => {
  const jobs = []
  const value = {
    n: 1, s: "строка", nan: NaN, inf: -Infinity, negZero: -0, u: undefined, big: 12345678901234567890n,
    at: new Date(1700000000000), bad: new Date(NaN), re: /a+b/gi,
    bytes: new Uint8Array([1, 2, 255]), floats: new Float32Array([1.5, -2]),
    buf: new Uint8Array([9, 8]).buffer, view: new DataView(new Uint8Array([7]).buffer),
    map: new Map([["k", [1, { deep: true }]]]), set: new Set([1, "2"]),
    blob: new Blob(["привет"], { type: "text/plain" }),
    tricky: { $t: "d", v: 0 },
    list: [1, undefined, null],
  }
  const enc = encodeValue(value, jobs)
  await Promise.all(jobs)
  const back = decodeValue(JSON.parse(JSON.stringify(enc)))
  assert.ok(Number.isNaN(back.nan))
  assert.equal(back.inf, -Infinity)
  assert.ok(Object.is(back.negZero, -0))
  assert.ok("u" in back && back.u === undefined)
  assert.equal(back.big, 12345678901234567890n)
  assert.equal(back.at.getTime(), 1700000000000)
  assert.ok(Number.isNaN(back.bad.getTime()))
  assert.equal(String(back.re), "/a+b/gi")
  assert.ok(back.bytes instanceof Uint8Array)
  assert.deepEqual([...back.bytes], [1, 2, 255])
  assert.ok(back.floats instanceof Float32Array)
  assert.deepEqual([...back.floats], [1.5, -2])
  assert.deepEqual([...new Uint8Array(back.buf)], [9, 8])
  assert.equal(back.view.getUint8(0), 7)
  assert.deepEqual([...back.map], [["k", [1, { deep: true }]]])
  assert.deepEqual([...back.set], [1, "2"])
  assert.ok(back.blob instanceof Blob)
  assert.equal(back.blob.type, "text/plain")
  assert.equal(await back.blob.text(), "привет")
  assert.deepEqual(back.tricky, { $t: "d", v: 0 }, "свой ключ $t у объекта — не тег")
  assert.deepEqual(back.list, [1, undefined, null])
  const cyclic = {}
  cyclic.self = cyclic
  assert.throws(() => encodeValue(cyclic))
})

test("сохранения: localStorage — снять и подложить ровно как в сохранении", () => {
  class FakeStorage {
    m = new Map()
    get length() { return this.m.size }
    key(i) { return [...this.m.keys()][i] ?? null }
    getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
    setItem(k, v) { this.m.set(k, String(v)) }
    clear() { this.m.clear() }
  }
  const ls = new FakeStorage()
  ls.setItem("old", "x")
  restoreLocalStorage(ls, { n: "3", "ключ": "значение" })
  assert.deepEqual(readLocalStorage(ls), { n: "3", "ключ": "значение" })
})

test("сохранения: сторож IndexedDB — один сигнал на пачку записей", async () => {
  let calls = 0
  class IDBObjectStore { put() { return "put" } add() {} delete() {} clear() {} }
  const g = { queueMicrotask, IDBObjectStore }
  installStorageWatch(() => calls++, g)
  const os = new IDBObjectStore()
  assert.equal(os.put(), "put")
  os.add()
  os.delete()
  await Promise.resolve()
  assert.equal(calls, 1)
  os.clear()
  await Promise.resolve()
  assert.equal(calls, 2)
})
