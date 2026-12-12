// Проверка сохранений игр клуба без сайта и без сети: локальная страница «мира»
// зовёт freakClient.prepareGameSave и открывает фрейм «каталога» (playgama.com), в нём
// фрейм «игры» (<сборка>.games.playgama.net) — хосты подменены на 127.0.0.1. Игра
// держит счётчик в localStorage и IndexedDB (с Uint8Array, Date и Blob).
//   npm run build && node scripts/game-saves-check.mjs          # ~1,5 мин: ждёт сбор раз в 60 с
//   npm run build && node scripts/game-saves-check.mjs --quick  # без него
import { _electron as electron } from "playwright-core"
import { createServer } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const quick = process.argv.includes("--quick")

const pages = {
  "/top.html": () => `<!doctype html><title>мир</title><body><script>
    window.saves = []
    freakClient.onGameSave((game, data) => saves.push({ game, data }))
    window.openGame = async (game, url, data, opts) => {
      await freakClient.prepareGameSave(game, url, data, opts)
      const f = document.createElement("iframe")
      f.id = "g"
      f.setAttribute("sandbox", "allow-scripts allow-same-origin")
      f.src = url
      document.body.append(f)
    }
    window.closeGame = () => document.getElementById("g")?.remove()
  </script>`,
  // Обёртка каталога: своё в localStorage и фрейм игры нужной сборки.
  "/outer.html": (port, q) => `<!doctype html><script>localStorage.setItem("wrapper", "seen")</script>
    <iframe src="http://${q.get("b") || "v1"}.games.playgama.net:${port}/game.html"></iframe>`,
  "/game.html": () => `<!doctype html><script>
    window.state = new Promise((res) => {
      const ls = Number(localStorage.getItem("n") || 0)
      const r = indexedDB.open("save", 1)
      r.onupgradeneeded = () => r.result.createObjectStore("kv")
      r.onerror = () => res({ error: String(r.error) })
      r.onsuccess = () => {
        window.db = r.result
        const tx = db.transaction("kv")
        const n = tx.objectStore("kv").get("n")
        const b = tx.objectStore("kv").get("blob")
        tx.oncomplete = async () => res({
          host: location.hostname, ls, idb: n.result?.n ?? 0,
          bytes: n.result ? Array.from(n.result.bytes) : null,
          date: n.result ? n.result.at instanceof Date : null,
          blob: b.result ? await b.result.text() : null,
        })
      }
    })
    window.bump = () => new Promise((res) => {
      const n = Number(localStorage.getItem("n") || 0) + 1
      localStorage.setItem("n", String(n))
      const tx = db.transaction("kv", "readwrite")
      tx.objectStore("kv").put({ n, bytes: new Uint8Array([n, 255]), at: new Date() }, "n")
      tx.objectStore("kv").put(new Blob(["blob " + n]), "blob")
      tx.oncomplete = () => res(n)
    })
  </script>`,
}

const server = createServer((req, res) => {
  const port = server.address().port
  const u = new URL(req.url, "http://x")
  const page = pages[u.pathname]
  if (!page) return res.writeHead(404).end()
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(port, u.searchParams))
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const port = server.address().port
const gameUrl = (build) => `http://playgama.com:${port}/outer.html?b=${build}`

const config = mkdtempSync(join(tmpdir(), "fr-saves-"))
let app, win
async function launch() {
  app = await electron.launch({
    args: [".", `--url=http://localhost:${port}/top.html`, "--host-resolver-rules=MAP playgama.com 127.0.0.1, MAP *.playgama.net 127.0.0.1"],
    env: { ...process.env, XDG_CONFIG_HOME: config },
  })
  win = await app.firstWindow()
  win.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 300)))
  app.process().stdout.on("data", (d) => String(d).includes("[gameSaves]") && process.stdout.write("  main: " + String(d).trim().replace(/\n/g, "\n  main: ") + "\n"))
  await win.waitForLoadState("load")
}

/** Фрейм игры: дождаться загрузки и выполнить в нём код. */
const inGame = (code) =>
  app.evaluate(async ({ BrowserWindow }, code) => {
    const w = BrowserWindow.getAllWindows()[0]
    for (let i = 0; i < 100; i++) {
      const f = w.webContents.mainFrame.framesInSubtree.find((f) => f.url.includes("/game.html"))
      if (f) {
        const r = await f.executeJavaScript(`typeof state === "object" ? (${code}) : null`).catch(() => null)
        if (r !== null) return r
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return { error: "фрейм игры не загрузился" }
  }, code)

async function open(build, data, opts) {
  await win.evaluate(([u, d, o]) => openGame("g1", u, d, o), [gameUrl(build), data, opts])
  return inGame("state")
}
const savesCount = () => win.evaluate(() => saves.length)
async function closeAndTakeSave() {
  const before = await savesCount()
  await win.evaluate(() => closeGame())
  await win.waitForTimeout(1200)
  const list = await win.evaluate(() => saves)
  return list.length > before ? list.at(-1) : null
}
const parse = (s) => (s ? JSON.parse(s.data) : null)

let failed = false
const check = (ok, what, extra) => {
  console.log(ok ? "ok  " : "FAIL", what, extra !== undefined ? JSON.stringify(extra) : "")
  if (!ok) failed = true
}

await launch()
check(await win.evaluate(() => typeof freakClient.prepareGameSave === "function" && typeof freakClient.onGameSave === "function"),
  "freakClient.prepareGameSave и onGameSave есть")

// 1. Чистая игра: счётчик 0 → 3, снимок при выходе.
let s = await open("v1", null)
check(s.ls === 0 && s.idb === 0, "новая игра: счётчик 0", s)
for (let i = 0; i < 3; i++) await inGame("bump()")
await win.waitForTimeout(1000) // IndexedDB перечитывается через 0,5 с после записи
const save1 = await closeAndTakeSave()
const p1 = parse(save1)
console.log("  снимок 1:", save1?.data.length, "симв.,", p1?.parts.map((p) => p.origin).join(", "))
const inner1 = p1?.parts.find((p) => p.origin.includes("v1.games"))
check(save1?.game === "g1" && p1?.v === 1, "при выходе из игры — снимок g1, формат 1")
check(inner1?.ls.n === "3" && inner1?.idb?.[0]?.stores?.[0]?.records?.length === 2, "в снимке localStorage и IndexedDB игры", inner1 && { ls: inner1.ls, dbs: inner1.idb?.length })
check(p1?.parts.some((p) => p.origin.startsWith("http://playgama.com") && p.ls.wrapper === "seen"), "в снимке и обёртка каталога (свой origin)")

// 2. «Начать заново»: wipe.
s = await open("v1", null, { wipe: true })
check(s.ls === 0 && s.idb === 0 && s.blob === null, "wipe: localStorage и IndexedDB пусты", s)
const save2 = await closeAndTakeSave()
check(save2 && !parse(save2).parts.some((p) => p.ls.n), "после wipe снимок без счётчика")

// 3. Подложить снимок 1.
s = await open("v1", save1.data)
check(s.ls === 3 && s.idb === 3, "снимок подложен до кода игры: счётчик 3 и там, и там", s)
check(s.bytes?.join() === "3,255" && s.date === true && s.blob === "blob 3", "Uint8Array, Date, Blob восстановлены", s)
await inGame("bump()")
await win.waitForTimeout(1000)
const save3 = await closeAndTakeSave()
check(parse(save3)?.id === p1.id, "линия сохранения та же (id)")

// 4. Новая сборка: v2.games.playgama.net вместо v1 — прогресс тот же.
s = await open("v2", save3.data)
check(s.host.startsWith("v2.") && s.ls === 4 && s.idb === 4, "смена поддомена сборки: счётчик 4 на месте", s)
await inGame("bump()")

// 5. Раз в 60 с — снимок без выхода из игры.
let tick = null
if (!quick) {
  const before = await savesCount()
  for (let i = 0; i < 70 && (await savesCount()) === before; i++) await win.waitForTimeout(1000)
  tick = (await win.evaluate(() => saves)).at(-1)
  const tp = parse(tick)
  check((await savesCount()) > before && tp.parts.some((p) => p.origin.includes("v2.games") && p.ls.n === "5"), "через ≤60 с — снимок без выхода (счётчик 5)")
  check(!tp.parts.some((p) => p.origin.includes("v1.games")), "часть старой сборки вытеснена новой")
} else {
  await win.waitForTimeout(1000)
  tick = await closeAndTakeSave()
  await open("v2", tick.data)
}

// 6. Клиент закрыли посреди игры: снимок до сайта не дошёл, журнал помнит.
await inGame("bump()")
await win.waitForTimeout(1000)
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
await app.waitForEvent("close").catch(() => {})
await launch()
s = await open("v2", tick.data)
check(s.ls === 6 && s.idb === 6, "после закрытия клиента: сайт дал старый снимок, клиент подложил свежий из журнала (6)", s)
const save6 = await closeAndTakeSave()
check(parse(save6)?.parts.some((p) => p.ls.n === "6"), "и отдал его сайту при выходе")

// 7. Чужой снимок (другой аккаунт) журнал не перебивает.
const foreign = JSON.stringify({ v: 1, id: "other", parts: [{ origin: `http://v2.games.playgama.net:${port}`, ls: { n: "42" } }] })
s = await open("v2", foreign)
check(s.ls === 42 && s.idb === 6, "чужой снимок (другая линия) — как есть, журнал не вмешался: localStorage 42, IndexedDB без части в снимке не тронута", s)
await closeAndTakeSave()

// 8. data: null — ничего не подкладывать.
s = await open("v2", null)
check(s.ls === 42, "data: null — хранилище не тронуто", s)

await app.evaluate(({ app }) => app.exit(0))
server.close()
process.exit(failed ? 1 : 0)
