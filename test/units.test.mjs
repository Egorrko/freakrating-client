// Чистая логика без Electron: node --test test/ (после npm run build).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { NavigationPolicy, isWorldPath } = require("../dist/main/navigation.js")
const { nextBackend, sanitize, availableBackends } = require("../dist/main/settings.js")
const { sanitizePresence } = require("../dist/main/discord.js")
const { parseCli } = require("../dist/main/config.js")
const { WindowVisibility } = require("../dist/main/visibility.js")
const { EscapeGesture } = require("../dist/main/escape.js")
const { isGameHost, isGameOrigin, clampVolume } = require("../dist/main/gameVolume.js")

// preload в node: вместо electron — пустышка; без window он ничего не ставит сам.
require.cache[require.resolve("electron")] = { exports: {} }
const { installGameVolume } = require("../dist/preload/preload.js")

test("свои адреса — в окне, чужие — в системный браузер", () => {
  const p = new NavigationPolicy("https://freakrating.lol/world")
  assert.equal(p.decide("https://freakrating.lol/players"), "allow")
  assert.equal(p.decide("https://api.freakrating.lol/x"), "allow")
  assert.equal(p.decide("http://freakrating.lol/"), "external")
  assert.equal(p.decide("https://freakrating.lol.evil.com/"), "external")
  assert.equal(p.decide("https://youtube.com/watch"), "external")
  assert.equal(p.decide("file:///etc/passwd"), "deny")
  assert.equal(p.decide("javascript:alert(1)"), "deny")
})

test("twitch.tv в окне только внутри OAuth-входа", () => {
  const p = new NavigationPolicy("https://freakrating.lol/world")
  assert.equal(p.decide("https://www.twitch.tv/somechannel"), "external")
  assert.equal(p.decide("https://id.twitch.tv/oauth2/authorize?client_id=x"), "allow")
  assert.equal(p.decide("https://www.twitch.tv/login"), "allow")
  assert.equal(p.decide("https://freakrating.lol/auth/user/twitch/callback?code=1"), "allow")
  assert.equal(p.decide("https://www.twitch.tv/somechannel"), "external")
})

test("дев-адрес из --url — свой", () => {
  const p = new NavigationPolicy("http://localhost:4000/world")
  assert.equal(p.decide("http://localhost:4000/dev/login/x"), "allow")
  assert.equal(p.decide("http://localhost:4001/"), "external")
  assert.ok(p.isAppUrl("https://freakrating.lol/world"))
})

test("путь мира", () => {
  assert.ok(isWorldPath("https://freakrating.lol/world"))
  assert.ok(isWorldPath("http://localhost:4000/world/lobby?x=1"))
  assert.ok(!isWorldPath("https://freakrating.lol/worlds"))
})

test("следующий графический режим", () => {
  assert.equal(nextBackend("auto", "win32"), "vulkan")
  assert.equal(nextBackend("vulkan", "win32"), "gl")
  assert.equal(nextBackend("gl", "win32"), "d3d11")
  assert.equal(nextBackend("auto", "linux", {}), "vulkan")
  assert.equal(nextBackend("auto", "linux", { WAYLAND_DISPLAY: "wayland-1" }), null)
  assert.deepEqual(availableBackends("linux", { XDG_SESSION_TYPE: "wayland" }), ["auto", "gl"])
})

test("битые настройки — значения по умолчанию", () => {
  const s = sanitize({ graphicsBackend: "metal", preferDiscreteGpu: "yes", ptt: { type: "mouse", button: 1, label: "ЛКМ" } })
  assert.equal(s.graphicsBackend, "auto")
  assert.equal(s.preferDiscreteGpu, true)
  assert.equal(s.ptt.label, "F8")
  assert.equal(sanitize({ ptt: null }).ptt, null)
})

test("статус Discord от страницы чистится", () => {
  const p = sanitizePresence({ details: "x".repeat(500), state: "1", evil: 1, buttonUrl: "https://evil.com", startTimestamp: -5 })
  assert.equal(p.details.length, 128)
  assert.equal(p.state, "1 ")
  assert.equal(p.buttonUrl, undefined)
  assert.equal(p.startTimestamp, undefined)
  assert.equal("evil" in p, false)
  assert.equal(sanitizePresence({ buttonUrl: "https://freakrating.lol/world" }).buttonLabel, "FreakRating")
  assert.equal(sanitizePresence("nope"), null)
})

test("флаги запуска", () => {
  assert.equal(parseCli([], {}).url, "https://freakrating.lol/world")
  assert.equal(parseCli(["--url=http://localhost:4000/world"], {}).url, "http://localhost:4000/world")
  assert.equal(parseCli([], { FREAK_URL: "http://x/world" }).url, "http://x/world")
})

test("видимость окна: событие только при смене", () => {
  const v = new WindowVisibility()
  const win = (minimized, visible) => ({ isMinimized: () => minimized, isVisible: () => visible })
  assert.equal(v.update(win(false, true)), null)
  assert.equal(v.update(win(true, true)), true)
  assert.equal(v.current, true)
  assert.equal(v.update(win(true, false)), null)
  assert.equal(v.update(win(false, true)), false)
  assert.equal(v.update(win(false, false)), true)
  assert.equal(v.update(win(false, true)), false)
})

test("Esc: придержать, дать активацию, отдать по порядку", async () => {
  const log = []
  let esc
  let release
  const target = {
    grantGesture: () => {
      log.push("grant")
      return new Promise((r) => (release = r))
    },
    // Свой повтор приходит в before-input-event синхронно — его не придерживаем.
    resend: (type, modifiers) => {
      assert.equal(esc.handle({ type, key: "Escape" }), false)
      log.push(`${type}:${modifiers.join("+")}`)
    },
  }
  esc = new EscapeGesture(target, 50)
  assert.equal(esc.handle({ type: "keyDown", key: "a" }), false)
  assert.equal(esc.handle({ type: "char", key: "Escape" }), false)
  assert.equal(esc.handle({ type: "keyDown", key: "Escape", shift: true }), true)
  assert.equal(esc.handle({ type: "keyUp", key: "Escape" }), true)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(log, ["grant"], "keyup не обгоняет keydown, пока нет активации")
  release()
  await esc.idle()
  assert.deepEqual(log, ["grant", "keyDown:shift", "grant", "keyUp:"])
})

test("Esc: автоповтор без активации, зависшая страница не держит клавишу", async () => {
  const log = []
  const esc = new EscapeGesture(
    {
      grantGesture: () => {
        log.push("grant")
        return new Promise(() => {})
      },
      resend: (type, modifiers) => log.push(`${type}:${modifiers.join("+")}`),
    },
    10,
  )
  esc.handle({ type: "keyDown", key: "Escape", isAutoRepeat: true })
  esc.handle({ type: "keyDown", key: "Escape" })
  await esc.idle()
  assert.deepEqual(log, ["keyDown:isautorepeat", "grant", "keyDown:"])
})

test("показ экрана: Wayland — окно портала, иначе своё; звук по ОС", () => {
  const { sourceMode, screenAudioKind } = require("../dist/main/screenShare.js")
  assert.equal(sourceMode("linux", { XDG_SESSION_TYPE: "wayland" }), "portal")
  assert.equal(sourceMode("linux", { WAYLAND_DISPLAY: "wayland-1" }), "portal")
  assert.equal(sourceMode("linux", { XDG_SESSION_TYPE: "x11" }), "picker")
  assert.equal(sourceMode("win32", {}), "picker")
  assert.equal(screenAudioKind("win32"), "loopback")
  assert.equal(screenAudioKind("linux"), "virtual-mic")
  assert.equal(screenAudioKind("darwin"), "none")
})

test("окно выбора: экраны по-русски", () => {
  const { screenName } = require("../dist/main/screenShare.js")
  assert.equal(screenName(0, 1), "Весь экран")
  assert.equal(screenName(1, 2), "Экран 2")
})

test("typeperf: движки 3D по процессам складываются, пустые — null", () => {
  const { parseTypeperf } = require("../dist/main/profile.js")
  const csv = [
    '"(PDH-CSV 4.0) (RTZ)(0)","\\\\PC\\GPU Engine(pid_10_luid_0x0_phys_0_eng_0_engtype_3D)\\Utilization Percentage","\\\\PC\\GPU Engine(pid_20_luid_0x0_phys_0_eng_0_engtype_3D)\\Utilization Percentage","\\\\PC\\Processor Information(_Total)\\% Processor Performance","\\\\PC\\Thermal Zone Information(\\_TZ.TZ00)\\Temperature"',
    '"11/14/2026 04:30:01.000","40.5","12.25","61.3","3332"',
    '"11/14/2026 04:30:02.000","50","","58",""',
    "Exiting, please wait...",
  ].join("\r\n")
  assert.deepEqual(parseTypeperf(csv), [
    { counter: "GPU Engine 3D\\Utilization Percentage", values: [52.8, 50] },
    { counter: "Processor Information(_Total)\\% Processor Performance", values: [61.3, 58] },
    { counter: "Thermal Zone Information(\\_TZ.TZ00)\\Temperature", values: [3332, null] },
  ])
  assert.deepEqual(parseTypeperf(""), [])
})

test("игры клуба: только хосты каталогов, на любой глубине поддоменов", () => {
  for (const host of [
    "playgama.com",
    "www.playgama.com",
    "demo.games.playgama.net",
    "html5.gamepix.com",
    "playkovo.com",
    "playkovo-cdn.com",
    "itch.io",
    "html-classic.itch.zone",
    "v6p9d9t4.ssl.hwcdn.net",
  ]) {
    assert.ok(isGameHost(host), host)
  }
  for (const host of ["freakrating.lol", "playgama.com.evil.com", "notplaygama.com", "itch.io.example.org", "youtube.com"]) {
    assert.ok(!isGameHost(host), host)
  }
  assert.ok(isGameOrigin("https://demo.games.playgama.net"))
  assert.ok(!isGameOrigin("null"))
  assert.ok(!isGameOrigin("file:///itch.io"))
  assert.ok(!isGameOrigin(undefined))
})

test("громкость игр: 0..1, не число — null; в настройках по умолчанию 1", () => {
  assert.equal(clampVolume(0.3), 0.3)
  assert.equal(clampVolume(-1), 0)
  assert.equal(clampVolume(5), 1)
  assert.equal(clampVolume(NaN), null)
  assert.equal(clampVolume("0.5"), null)
  assert.equal(sanitize({}).gameVolume, 1)
  assert.equal(sanitize({ gameVolume: 0.4 }).gameVolume, 0.4)
  assert.equal(sanitize({ gameVolume: 7 }).gameVolume, 1)
})

/** Web Audio и <audio> из пустышек: связи узлов — в outs, настоящая громкость — в _v. */
function fakeWindow() {
  class AudioParam {
    _v = 1
    get value() {
      return this._v
    }
    set value(v) {
      this._v = v
    }
    cancelScheduledValues() {}
    setTargetAtTime(v) {
      this._v = v
    }
  }
  class AudioNode {
    constructor(ctx) {
      this._ctx = ctx
      this.outs = new Set()
    }
    get context() {
      return this._ctx
    }
    connect(target) {
      this.outs.add(target)
      return target
    }
    disconnect(target) {
      if (target === undefined) this.outs.clear()
      else if (!this.outs.delete(target)) throw new Error("InvalidAccessError")
    }
  }
  class AudioDestinationNode extends AudioNode {}
  class GainNode extends AudioNode {
    _gain = new AudioParam()
    get gain() {
      return this._gain
    }
  }
  class BaseAudioContext {
    constructor() {
      this.destination = new AudioDestinationNode(this)
    }
    get currentTime() {
      return 0
    }
    createGain() {
      return new GainNode(this)
    }
  }
  class AudioContext extends BaseAudioContext {
    createMediaElementSource() {
      return new AudioNode(this)
    }
  }
  class OfflineAudioContext extends BaseAudioContext {}
  class HTMLMediaElement {
    _v = 1
    get volume() {
      return this._v
    }
    set volume(v) {
      if (!(v >= 0 && v <= 1)) throw new RangeError("IndexSizeError")
      this._v = v
    }
    play() {
      return Promise.resolve()
    }
  }
  const listeners = {}
  return {
    AudioParam,
    AudioNode,
    AudioDestinationNode,
    GainNode,
    BaseAudioContext,
    AudioContext,
    OfflineAudioContext,
    HTMLMediaElement,
    listeners,
    Object: { prototype: {} }, // у каждого окна свой: по нему регулятор узнаёт окно
    addEventListener: (type, fn) => (listeners[type] = fn),
  }
}

test("регулятор: Web Audio идёт в destination через общий GainNode контекста", () => {
  const g = fakeWindow()
  const setVolume = installGameVolume(0.5, g)
  const ctx = new g.AudioContext()
  const a = new g.AudioNode(ctx)
  const b = new g.AudioNode(ctx)
  assert.equal(a.connect(ctx.destination), ctx.destination)
  b.connect(ctx.destination)
  const [gain] = a.outs
  assert.ok(gain instanceof g.GainNode)
  assert.deepEqual([...b.outs], [gain])
  assert.deepEqual([...gain.outs], [ctx.destination])
  assert.equal(gain.gain.value, 0.5)

  setVolume(0.2)
  assert.equal(gain.gain.value, 0.2)
  setVolume("громко")
  assert.equal(gain.gain.value, 0.2)

  // Новый контекст — свой GainNode уже на текущей громкости.
  const ctx2 = new g.AudioContext()
  const c = new g.AudioNode(ctx2)
  c.connect(ctx2.destination)
  assert.equal([...c.outs][0].gain.value, 0.2)

  // disconnect(destination) рвёт связь с GainNode.
  a.disconnect(ctx.destination)
  assert.equal(a.outs.size, 0)
  // Прочие связи — как были.
  const d = new g.AudioNode(ctx)
  assert.equal(a.connect(d), d)
  assert.deepEqual([...a.outs], [d])
})

test("регулятор: OfflineAudioContext не трогаем — он не играет вслух", () => {
  const g = fakeWindow()
  installGameVolume(0.5, g)
  const off = new g.OfflineAudioContext()
  const a = new g.AudioNode(off)
  a.connect(off.destination)
  assert.deepEqual([...a.outs], [off.destination])
})

test("регулятор: <audio> играет громкость игры × общую, игра видит свою", () => {
  const g = fakeWindow()
  const setVolume = installGameVolume(0.5, g)
  const el = new g.HTMLMediaElement()
  el.volume = 0.8
  assert.equal(el.volume, 0.8)
  assert.equal(el._v, 0.4)
  setVolume(0.25)
  assert.equal(el._v, 0.2)
  assert.equal(el.volume, 0.8)
  assert.throws(() => (el.volume = 2), RangeError)
  assert.equal(el._v, 0.2)

  // Громкость не задавали: приглушаем на play() или по событию play.
  const plain = new g.HTMLMediaElement()
  void plain.play()
  assert.equal(plain._v, 0.25)
  assert.equal(plain.volume, 1)
  const autoplay = new g.HTMLMediaElement()
  g.listeners.play({ target: autoplay })
  assert.equal(autoplay._v, 0.25)

  // Пущен в Web Audio — его приглушит GainNode, элемент не умножаем.
  const routed = new g.HTMLMediaElement()
  routed.volume = 0.6
  new g.AudioContext().createMediaElementSource(routed)
  assert.equal(routed._v, 0.6)
  setVolume(1)
  assert.equal(routed._v, 0.6)
  assert.equal(el._v, 0.8)
})

test("регулятор: same-origin about:blank внутри игры — тоже через регулятор", () => {
  const g = fakeWindow()
  const child = fakeWindow()
  class HTMLIFrameElement {
    get contentWindow() {
      return child
    }
    get contentDocument() {
      return {}
    }
  }
  g.HTMLIFrameElement = HTMLIFrameElement
  const setVolume = installGameVolume(0.5, g)
  const frame = new HTMLIFrameElement()
  assert.equal(frame.contentWindow, child)
  const ctx = new child.AudioContext()
  const a = new child.AudioNode(ctx)
  a.connect(ctx.destination)
  const [gain] = a.outs
  assert.ok(gain instanceof child.GainNode)
  setVolume(0.1)
  assert.equal(gain.gain.value, 0.1)
  const el = new child.HTMLMediaElement()
  el.volume = 0.5
  assert.equal(el._v, 0.05)
  // Повторное обращение не ставит регулятор второй раз.
  void frame.contentDocument
  a.connect(ctx.destination)
  assert.deepEqual([...a.outs], [gain])
})
