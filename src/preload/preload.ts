// window.freakClient — узкое API клиента для страницы мира. Контракт: docs/API.md.
// Preload работает в sandbox: только `electron`, никаких своих модулей.
// Он же исполняется во всех подфреймах (nodeIntegrationInSubFrames, без Node):
// во фреймах игр клуба ставит регулятор громкости, в прочих ничего не делает.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron"

const API_VERSION = 1

type Unsubscribe = () => void

function subscribe<T>(channel: string, cb: (payload: T) => void): Unsubscribe {
  if (typeof cb !== "function") throw new TypeError("callback must be a function")
  const listener = (_e: IpcRendererEvent, payload: T) => {
    try {
      cb(payload)
    } catch (err) {
      console.error("[freakClient]", channel, err)
    }
  }
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

// Событие о восстановлении приходит на did-finish-load — страница могла ещё не
// подписаться. Запоминаем и отдаём при подписке.
let lastRecovery: unknown = null

function onCrashRecovered(cb: (info: unknown) => void): Unsubscribe {
  const unsubscribe = subscribe("fc:crashRecovered", cb)
  if (lastRecovery) {
    const payload = lastRecovery
    queueMicrotask(() => cb(payload))
  }
  return unsubscribe
}

// Окно свёрнуто или спрятано. Страница могла подписаться позже события — отдаём
// последнее «спрятано» при подписке.
let windowHidden = false

function onWindowVisibility(cb: (hidden: boolean) => void): Unsubscribe {
  const unsubscribe = subscribe("fc:windowVisibility", cb)
  if (windowHidden) queueMicrotask(() => cb(true))
  return unsubscribe
}

function exposeClient(): void {
  ipcRenderer.on("fc:crashRecovered", (_e, payload) => {
    lastRecovery = payload
  })
  ipcRenderer.on("fc:windowVisibility", (_e, hidden: boolean) => {
    windowHidden = hidden === true
  })

  const info = ipcRenderer.sendSync("fc:info") as {
    clientVersion: string
    platform: string
    screenAudio: string
    gameVolume: number
  }

  const api = {
    apiVersion: API_VERSION,
    clientVersion: info.clientVersion,
    platform: info.platform,

    /** Esc даёт странице пользовательскую активацию: после него можно снова захватить мышь. */
    escapeGesture: true,

    /** Рация глобальной клавишей: "down" — нажали, "up" — отпустили. */
    onPtt: (cb: (state: "down" | "up") => void): Unsubscribe => subscribe("fc:ptt", cb),

    /** Мир перезагружен после падения GPU/страницы. */
    onCrashRecovered,

    /** Окно свернули или спрятали (`true`) и вернули (`false`): не рисовать кадры, пока не видно. */
    onWindowVisibility,

    /** Настройки клиента поменялись (игрок что-то переключил в окне настроек). */
    onSettingsChanged: (cb: (settings: unknown) => void): Unsubscribe => subscribe("fc:settingsChanged", cb),

    /** Статус в Discord; null — убрать. */
    setPresence: (presence: unknown): void => ipcRenderer.send("fc:setPresence", presence ?? null),

    getDiagnostics: (): Promise<unknown> => ipcRenderer.invoke("fc:getDiagnostics"),

    getSettings: (): Promise<unknown> => ipcRenderer.invoke("fc:getSettings"),

    /** Сохранить графический бэкенд; применится после relaunch(). */
    setGraphicsBackend: (backend: string): Promise<unknown> => ipcRenderer.invoke("fc:setGraphicsBackend", backend),

    /** Перезапустить клиент (после смены бэкенда). Вернёт мир на тот же адрес. */
    relaunch: (): Promise<void> => ipcRenderer.invoke("fc:relaunch"),

    /** Открыть окно настроек клиента. */
    openSettings: (): Promise<void> => ipcRenderer.invoke("fc:openSettings"),

    /**
     * Показ экрана: getDisplayMedia работает, звук — `screenAudio`:
     * "loopback" — уже в дорожке getDisplayMedia, "virtual-mic" — взять startScreenAudio, "none" — нет.
     */
    screenShare: true,
    screenAudio: info.screenAudio,

    /** Linux: свести звук программ (кроме клиента) в микрофон; его метка для getUserMedia или null. */
    startScreenAudio: (): Promise<{ deviceLabel: string } | null> => ipcRenderer.invoke("fc:startScreenAudio"),

    stopScreenAudio: (): Promise<void> => ipcRenderer.invoke("fc:stopScreenAudio"),

    /**
     * Громкость игр клуба (0..1), сохранённая в клиенте, — на момент загрузки страницы.
     * contextBridge копирует значения, геттер не переживёт: после setGameVolume
     * текущее — то, что вернул его промис.
     */
    gameVolume: info.gameVolume,

    /** Громкость всех игр клуба во фреймах мира, 0..1. Помнится в настройках клиента. */
    setGameVolume: (volume: number): Promise<number | null> => ipcRenderer.invoke("fc:setGameVolume", volume),
  }

  contextBridge.exposeInMainWorld("freakClient", Object.freeze(api))
}

// ---------- фреймы игр клуба ----------

/**
 * Фрейм игры клуба: main по origin фрейма отвечает текущей громкостью или null
 * (не игра). Регулятор ставится в главный мир фрейма синхронно, до кода игры;
 * игре не достаётся ничего — функция громкости остаётся у preload.
 */
function setupGameFrame(): void {
  const initial: unknown = ipcRenderer.sendSync("fc:gameFrame")
  if (typeof initial !== "number") return
  const setVolume = contextBridge.executeInMainWorld({ func: installGameVolume, args: [initial] }) as unknown
  if (typeof setVolume !== "function") return
  ipcRenderer.on("fc:gameVolume", (_e, volume: unknown) => {
    if (typeof volume === "number") setVolume(volume)
  })
}

/**
 * Регулятор громкости в главном мире фрейма. Сериализуется executeInMainWorld:
 * только своё и `g`, никаких внешних имён. Возвращает установщик громкости 0..1.
 *
 * - Web Audio: всё, что подключают к `destination` настоящего AudioContext, идёт
 *   в общий GainNode этого контекста, а он — в `destination`. Сам `destination`
 *   не подменён (maxChannelCount и прочее — настоящие). Подмена — на прототипе
 *   AudioNode, поэтому новые контексты (и webkitAudioContext, где он есть) тоже.
 * - <audio>/<video>: настоящая громкость = заданная игрой × общая; игра читает
 *   свою. Элемент, пущенный в Web Audio (createMediaElementSource), не
 *   умножаем — его приглушит GainNode.
 * - Same-origin фреймы без своего документа (about:blank, srcdoc), куда preload
 *   не попадает, получают регулятор при обращении к contentWindow/contentDocument.
 */
export function installGameVolume(initial: number, g: any = globalThis): (volume: number) => void {
  const clamp = (v: unknown): number | null =>
    typeof v === "number" && !Number.isNaN(v) ? Math.min(1, Math.max(0, v)) : null
  let master = clamp(initial) ?? 1
  const updaters = new Set<WeakRef<object>>()
  const apply: Array<(target: any) => void> = []

  function patch(proto: any, name: string, make: (original: any) => any): void {
    const desc = Object.getOwnPropertyDescriptor(proto, name)
    if (!desc || typeof desc.value !== "function") return
    Object.defineProperty(proto, name, { ...desc, value: make(desc.value) })
  }

  const accessor = (proto: any, name: string, kind: "get" | "set"): any =>
    proto && Object.getOwnPropertyDescriptor(proto, name)?.[kind]
  /** Окна с регулятором — по их Object.prototype: у каждого документа свой. */
  const done = new WeakSet<object>()

  /** Регулятор в окно `g`: это или same-origin окно фрейма внутри него. */
  const patchWindow = (g: any): void => {
    const key = g.Object?.prototype
    if (!key || done.has(key)) return
    done.add(key)

    // ---- Web Audio ----
    const AudioNodeP = g.AudioNode?.prototype
    const Ctx = g.AudioContext ?? g.webkitAudioContext
    const Dest = g.AudioDestinationNode
    const ParamP = g.AudioParam?.prototype
    const BaseP = (g.BaseAudioContext ?? Ctx)?.prototype
    const contextOf = accessor(AudioNodeP, "context", "get")
    const gainOf = accessor(g.GainNode?.prototype, "gain", "get")
    const setValue = accessor(ParamP, "value", "set")
    const currentTime = accessor(BaseP, "currentTime", "get")
    if (AudioNodeP && Ctx && Dest && contextOf && gainOf && setValue && currentTime) {
      const connect = AudioNodeP.connect
      const cancel = ParamP.cancelScheduledValues
      const setTarget = ParamP.setTargetAtTime
      const createGain = BaseP.createGain
      const gains = new WeakMap<object, any>()
      const own = new WeakSet<object>()

      const setGain = (gain: any): void => {
        const param = gainOf.call(gain)
        try {
          const now = currentTime.call(contextOf.call(gain))
          cancel.call(param, now)
          setTarget.call(param, master, now, 0.015)
        } catch {
          setValue.call(param, master)
        }
      }
      apply.push((t) => {
        if (own.has(t)) setGain(t)
      })

      /** GainNode контекста, если target — destination настоящего (не offline) AudioContext. */
      const gainFor = (target: unknown, create: boolean): any => {
        if (!(target instanceof Dest)) return null
        const ctx = contextOf.call(target)
        if (!(ctx instanceof Ctx)) return null
        let gain = gains.get(ctx)
        if (!gain && create) {
          gain = createGain.call(ctx)
          setValue.call(gainOf.call(gain), master)
          connect.call(gain, target)
          gains.set(ctx, gain)
          own.add(gain)
          updaters.add(new WeakRef(gain))
        }
        return gain ?? null
      }

      patch(AudioNodeP, "connect", (original) =>
        function connect(this: any, target: unknown, ...rest: unknown[]) {
          const gain = own.has(this) ? null : gainFor(target, true)
          if (!gain) return original.call(this, target, ...rest)
          original.call(this, gain, ...rest)
          return target
        },
      )
      patch(AudioNodeP, "disconnect", (original) =>
        function disconnect(this: any, ...args: unknown[]) {
          const gain = own.has(this) ? null : gainFor(args[0], false)
          if (gain) args[0] = gain
          return original.apply(this, args)
        },
      )
    }

    // ---- <audio>/<video> ----
    const MediaP = g.HTMLMediaElement?.prototype
    const volume = MediaP && Object.getOwnPropertyDescriptor(MediaP, "volume")
    if (volume?.get && volume.set) {
      const wanted = new WeakMap<object, number>()
      const viaWebAudio = new WeakSet<object>()

      const setReal = (el: any): void => {
        const w = wanted.get(el) ?? 1
        volume.set.call(el, viaWebAudio.has(el) ? w : w * master)
      }
      const track = (el: any): void => {
        if (!el || wanted.has(el) || !(el instanceof g.HTMLMediaElement)) return
        wanted.set(el, volume.get.call(el))
        updaters.add(new WeakRef(el))
        setReal(el)
      }
      apply.push((t) => {
        if (wanted.has(t)) setReal(t)
      })

      Object.defineProperty(MediaP, "volume", {
        ...volume,
        get(this: any) {
          return wanted.has(this) ? wanted.get(this) : volume.get.call(this)
        },
        set(this: any, v: number) {
          volume.set.call(this, v) // своя проверка диапазона и исключения — как у браузера
          if (!wanted.has(this)) updaters.add(new WeakRef(this))
          wanted.set(this, volume.get.call(this))
          setReal(this)
        },
      })
      patch(MediaP, "play", (original) =>
        function play(this: any, ...args: unknown[]) {
          track(this)
          return original.apply(this, args)
        },
      )
      if (Ctx) {
        patch(Ctx.prototype, "createMediaElementSource", (original) =>
          function createMediaElementSource(this: any, el: any) {
            const node = original.call(this, el)
            track(el)
            viaWebAudio.add(el)
            setReal(el)
            return node
          },
        )
      }
      // autoplay и play() до установки: элементы в документе ловим по событию.
      g.addEventListener?.("play", (e: any) => track(e.target), true)
    }

    // ---- about:blank и srcdoc внутри игры ----
    // Preload в них не исполняется, а игра или реклама может взять звук оттуда.
    // Ставим регулятор при первом обращении к contentWindow/contentDocument.
    const FrameP = g.HTMLIFrameElement?.prototype
    const frameWindow = accessor(FrameP, "contentWindow", "get")
    if (frameWindow) {
      for (const name of ["contentWindow", "contentDocument"]) {
        const desc = Object.getOwnPropertyDescriptor(FrameP, name)
        if (!desc?.get) continue
        const get = desc.get
        Object.defineProperty(FrameP, name, {
          ...desc,
          get(this: any) {
            const child = frameWindow.call(this)
            if (child) {
              try {
                patchWindow(child)
              } catch {
                // чужой origin: туда не достать, у игрового хоста там свой preload
              }
            }
            return get.call(this)
          },
        })
      }
    }

  }
  patchWindow(g)

  return function setGameVolume(v: number): void {
    const next = clamp(v)
    if (next === null) return
    master = next
    for (const ref of updaters) {
      const target = ref.deref()
      if (!target) {
        updaters.delete(ref)
        continue
      }
      for (const fn of apply) fn(target)
    }
  }
}

if (typeof window !== "undefined") {
  if (window.top === window) exposeClient()
  else setupGameFrame()
}
