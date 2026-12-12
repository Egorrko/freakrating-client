// Проверка громкости игр клуба без сайта и без сети: локальная страница «мира»,
// в ней фрейм «каталога» (playgama.com), в нём фрейм «игры» (*.games.playgama.net) —
// хосты подменены на 127.0.0.1 через --host-resolver-rules. Игра играет <audio> и
// осциллятор Web Audio; страница мира зовёт freakClient.setGameVolume.
//   npm run build && node scripts/game-volume-check.mjs
import { _electron as electron } from "playwright-core"
import { createServer } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Тишина 1 с: WAV, чтобы <audio> реально играл.
function wav() {
  const rate = 8000, n = rate
  const b = Buffer.alloc(44 + n)
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34)
  b.write("data", 36); b.writeUInt32LE(n, 40); b.fill(128, 44)
  return b
}

const pages = {
  "/top.html": (port) => `<!doctype html><title>мир</title>
    <iframe sandbox="allow-scripts allow-same-origin allow-pointer-lock allow-forms"
      src="http://playgama.com:${port}/outer.html"></iframe>
    <iframe src="http://example.org:${port}/game.html"></iframe>`,
  "/outer.html": (port) => `<!doctype html><iframe src="http://demo.games.playgama.net:${port}/game.html"></iframe>`,
  "/game.html": () => `<!doctype html><script>
    const ctx = new AudioContext()
    const osc = ctx.createOscillator()
    const ret = osc.connect(ctx.destination)
    osc.start()
    const a = new Audio("/silence.wav"); a.loop = true; a.volume = 0.5; a.play().catch(() => {})
    // Настоящая громкость элемента — геттером из чистого about:blank (если туда регулятор не встал).
    const probe = document.createElement("iframe"); document.documentElement.append(probe)
    const realVolume = (el) => Object.getOwnPropertyDescriptor(probe.contentWindow.HTMLMediaElement.prototype, "volume").get.call(el)
    window.report = () => ({
      host: location.host,
      connectPatched: !String(AudioNode.prototype.connect).includes("[native code]"),
      connectReturnsTarget: ret === ctx.destination,
      blankPatched: !String(probe.contentWindow.AudioNode.prototype.connect).includes("[native code]"),
      destinationIsReal: ctx.destination instanceof AudioDestinationNode,
      gameSees: a.volume,
      real: realVolume(a),
      freakClient: typeof window.freakClient,
      ctxState: ctx.state,
    })
  </script>`,
}

const server = createServer((req, res) => {
  const port = server.address().port
  const path = new URL(req.url, "http://x").pathname
  if (path === "/silence.wav") return res.writeHead(200, { "content-type": "audio/wav" }).end(wav())
  const page = pages[path]
  if (!page) return res.writeHead(404).end()
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(port))
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const port = server.address().port

const config = mkdtempSync(join(tmpdir(), "fr-volume-"))
const app = await electron.launch({
  args: [
    ".",
    `--url=http://localhost:${port}/top.html`,
    "--host-resolver-rules=MAP playgama.com 127.0.0.1, MAP *.playgama.net 127.0.0.1, MAP example.org 127.0.0.1",
  ],
  env: { ...process.env, XDG_CONFIG_HOME: config },
})
const win = await app.firstWindow()
win.on("console", (m) => m.type() === "error" && console.log("console:", m.text().slice(0, 300)))
await win.waitForLoadState("load")
await win.waitForTimeout(1500)

const reports = () =>
  app.evaluate(async ({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const frames = w.webContents.mainFrame.framesInSubtree.filter((f) => f.url.endsWith("/game.html"))
    return Promise.all(
      frames.map((f) => f.executeJavaScript("report()").catch((e) => ({ host: f.url, error: String(e) }))),
    )
  })

let failed = false
const check = (ok, what) => {
  console.log(ok ? "ok  " : "FAIL", what)
  if (!ok) failed = true
}

const before = await reports()
console.log("до:", JSON.stringify(before))
const top = await win.evaluate(() => ({
  gameVolume: window.freakClient?.gameVolume,
  setGameVolume: typeof window.freakClient?.setGameVolume,
}))
console.log("верх:", JSON.stringify(top))
check(top.setGameVolume === "function" && top.gameVolume === 1, "freakClient.setGameVolume есть, gameVolume = 1")

const saved = await win.evaluate(() => window.freakClient.setGameVolume(0.2))
await win.waitForTimeout(300)
const after = await reports()
console.log("после setGameVolume(0.2):", JSON.stringify(after), "ответ:", saved)

const game = (list) => list.find((r) => r.host.includes("playgama"))
const other = (list) => list.find((r) => r.host.includes("example.org"))
check(saved === 0.2, "setGameVolume вернул 0.2")
check(game(before)?.connectPatched, "регулятор во фрейме игры второго уровня (playgama.net)")
check(game(before)?.connectReturnsTarget && game(before)?.destinationIsReal, "connect возвращает destination, destination настоящий")
check(game(before)?.freakClient === "undefined", "игре freakClient не виден")
check(Math.abs(game(before)?.real - 0.5) < 1e-6, "до: настоящая громкость <audio> 0.5")
check(game(after)?.gameSees === 0.5, "после: игра видит свою громкость 0.5")
check(Math.abs(game(after)?.real - 0.1) < 1e-6, "после: настоящая громкость <audio> 0.5 × 0.2 = 0.1")
check(other(before) && !other(before).connectPatched && other(after).real === 0.5, "чужой хост (example.org) не тронут")
check(game(before)?.blankPatched, "about:blank внутри игры — тоже с регулятором")

// Перезагрузка: громкость помнится и встаёт в новую игру сразу.
await win.reload()
await win.waitForLoadState("load")
await win.waitForTimeout(1500)
const reloaded = await reports()
check((await win.evaluate(() => window.freakClient.gameVolume)) === 0.2, "после перезагрузки: gameVolume = 0.2")
check((await win.evaluate(() => window.freakClient.setGameVolume("громко"))) === null, "не число — null, ничего не меняется")
check(Math.abs(game(reloaded)?.real - 0.1) < 1e-6, "после перезагрузки: 0.1 сразу, без вызова")

await app.evaluate(({ app }) => app.exit(0))
server.close()
process.exit(failed ? 1 : 0)
