// window.freakClient — узкое API клиента для страницы мира. Контракт: docs/API.md.
// Preload работает в sandbox: только `electron`, никаких своих модулей.
// Он же исполняется во всех подфреймах (nodeIntegrationInSubFrames, без Node):
// во фреймах игр клуба ставит регулятор громкости и подкладывает и снимает
// сохранения, в прочих ничего не делает.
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

    /**
     * Сохранение игры клуба — до `iframe.src = url`: фреймы игры (верхний с адресом
     * url и всё внутри) при загрузке получат data до кода игры. wipe — очистить.
     */
    prepareGameSave: (game: string, url: string, data: string | null, opts?: { wipe?: boolean }): Promise<void> =>
      ipcRenderer.invoke("fc:prepareGameSave", game, url, data ?? null, { wipe: opts?.wipe === true }),

    /** Снимок хранилища игры: при выходе из неё и раз в 60 с, если изменился. */
    onGameSave: (cb: (game: string, data: string) => void): Unsubscribe =>
      subscribe<{ game: string; data: string }>("fc:gameSave", (p) => cb(p.game, p.data)),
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

// ---------- сохранения игр клуба ----------
// Main решает, чей это фрейм и что подложить (src/main/gameSaveHost.ts); здесь —
// только хранилище своего origin'а. Всё в изолированном мире preload: игра не видит
// ни кода, ни данных; localStorage и IndexedDB у миров одни.

/** Как в src/main/gameSaves.ts (preload в sandbox не импортирует свои модули). */
const MAX_SAVE_BYTES = 5 * 1024 * 1024
/**
 * После записи в IndexedDB перечитать её не раньше чем через столько: игры пишут
 * пачками, а при выходе прочесть уже нельзя — уходит последнее прочитанное.
 */
const IDB_REREAD_MS = 500

interface IdbDb {
  name: string
  version: number
  stores: Array<{
    name: string
    keyPath: string | string[] | null
    autoIncrement: boolean
    indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>
    records: Array<[unknown, unknown]>
  }>
}
interface SaveJob {
  wipe: boolean
  part: { origin: string; ls: Record<string, string>; idb?: IdbDb[] } | null
}

function setupGameSaveFrame(): void {
  let job: SaveJob | null
  try {
    job = ipcRenderer.sendSync("fc:save:attach") as SaveJob | null
  } catch {
    return
  }
  if (!job) return
  const g = globalThis as any
  if (job.wipe) {
    // IndexedDB чистится только асинхронно, а игра откроет базы сразу. Останавливаем
    // загрузку документа (код игры не начнётся), чистим и перезагружаем фрейм:
    // второй раз main уже ничего не поручит.
    g.stop()
    void wipeThenReload(g, job.part)
    return
  }
  if (job.part) {
    const part = job.part
    try {
      restoreLocalStorage(g.localStorage, part.ls)
      // Запросы встают в очередь баз раньше любого open игры: она увидит восстановленное.
      if (part.idb?.length) {
        restoreIdb(g.indexedDB, part.idb).catch((err) => restoreFailed(err))
      }
    } catch (err) {
      restoreFailed(err)
    }
  }
  watchGameStorage(g)
}

function restoreFailed(err: unknown): void {
  console.error("[freakClient] сохранение игры не подложилось", err)
  ipcRenderer.send("fc:save:part", { restoreFailed: true })
}

async function wipeThenReload(g: any, part: SaveJob["part"]): Promise<void> {
  try {
    g.localStorage.clear()
    const dbs: Array<{ name?: string }> = await g.indexedDB.databases()
    await Promise.all(
      dbs.map(
        (d) =>
          new Promise<void>((resolve) => {
            if (!d.name) return resolve()
            const r = g.indexedDB.deleteDatabase(d.name)
            r.onsuccess = r.onerror = r.onblocked = () => resolve()
          }),
      ),
    )
    if (part) {
      restoreLocalStorage(g.localStorage, part.ls)
      if (part.idb?.length) await restoreIdb(g.indexedDB, part.idb)
    }
  } catch (err) {
    console.error("[freakClient] очистка сохранения игры", err)
  }
  g.location.reload()
}

/**
 * Снимок своего origin'а: по запросу main (раз в 60 с) и при выгрузке. localStorage
 * читается всегда свежим, IndexedDB — после записей игры (ловим их в главном
 * мире) с задержкой 0,5 с и при первом сборе. При выгрузке IndexedDB асинхронно не
 * прочесть — уходит последняя прочитанная.
 */
function watchGameStorage(g: any): void {
  /** undefined — не читали (main оставит прежнюю), null — не влезла в лимит. */
  let idb: IdbDb[] | null | undefined
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let reading: Promise<void> | null = null
  let lastSent = ""

  const readNow = (): Promise<void> =>
    (reading ??= readIdb(g.indexedDB, MAX_SAVE_BYTES)
      .then((r) => {
        idb = r
      })
      .catch((err) => console.error("[freakClient] чтение IndexedDB игры", err))
      .finally(() => {
        reading = null
      }))
  /** Перечитать через IDB_REREAD_MS (или 4 прошлых чтения — большая база); записи во время чтения — ещё раз. */
  let lastReadMs = 0
  const changed = (): void => {
    dirty = true
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      dirty = false
      const t0 = Date.now()
      void readNow().then(() => {
        lastReadMs = Date.now() - t0
        if (dirty) changed()
      })
    }, Math.max(IDB_REREAD_MS, 4 * lastReadMs))
  }
  try {
    contextBridge.executeInMainWorld({ func: installStorageWatch, args: [changed] })
  } catch {
    // без сторожа IndexedDB перечитывается только раз в 60 с
    dirty = true
  }
  const partNow = () => {
    const part: { ls: Record<string, string>; idb?: IdbDb[] | null } = { ls: readLocalStorage(g.localStorage) }
    if (idb !== undefined) part.idb = idb
    return part
  }

  ipcRenderer.on("fc:save:collect", async (_e, req: number) => {
    if (dirty || idb === undefined || reading) {
      dirty = false
      if (timer) clearTimeout(timer)
      timer = null
      await readNow()
    }
    const part = partNow()
    const s = JSON.stringify(part)
    ipcRenderer.send("fc:save:part", { req, part: s === lastSent ? null : part })
    lastSent = s
  })
  g.addEventListener("pagehide", () => {
    ipcRenderer.send("fc:save:part", { final: true, part: partNow() })
  })
}

/**
 * Сторож записей IndexedDB в главном мире фрейма игры. Сериализуется
 * executeInMainWorld: только свои имена. notify — функция preload (через мост).
 */
export function installStorageWatch(notify: () => void, g: any = globalThis): void {
  const micro = g.queueMicrotask.bind(g)
  let queued = false
  const ping = (): void => {
    if (queued) return
    queued = true
    micro(() => {
      queued = false
      try {
        notify()
      } catch {}
    })
  }
  const wrap = (proto: any, names: string[]): void => {
    for (const name of names) {
      const desc = proto && Object.getOwnPropertyDescriptor(proto, name)
      if (!desc || typeof desc.value !== "function") continue
      const original = desc.value
      Object.defineProperty(proto, name, {
        ...desc,
        value: function (this: unknown, ...args: unknown[]) {
          ping()
          return original.apply(this, args)
        },
      })
    }
  }
  wrap(g.IDBObjectStore?.prototype, ["put", "add", "delete", "clear", "createIndex", "deleteIndex"])
  wrap(g.IDBCursor?.prototype, ["update", "delete"])
  wrap(g.IDBDatabase?.prototype, ["createObjectStore", "deleteObjectStore"])
  wrap(g.IDBFactory?.prototype, ["deleteDatabase"])
}

export function readLocalStorage(ls: Storage): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i)
    if (k !== null) out[k] = ls.getItem(k) ?? ""
  }
  return out
}

/** Хранилище origin'а — ровно как в сохранении. */
export function restoreLocalStorage(ls: Storage, entries: Record<string, string>): void {
  ls.clear()
  for (const [k, v] of Object.entries(entries)) ls.setItem(k, v)
}

/**
 * Все базы origin'а: схема (хранилища, индексы) и записи. Больше budget байт
 * JSON — null (не влезет в снимок, не тащим).
 */
export async function readIdb(idb: IDBFactory, budget: number): Promise<IdbDb[] | null> {
  const out: IdbDb[] = []
  let size = 0
  for (const info of await idb.databases()) {
    if (!info.name) continue
    const name = info.name
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const r = idb.open(name)
      // Базу удалили между databases() и open — не создаём пустую.
      r.onupgradeneeded = () => r.transaction?.abort()
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => resolve(null)
    })
    if (!db) continue
    db.onversionchange = () => db.close()
    try {
      const names = Array.from(db.objectStoreNames)
      const entry: IdbDb = { name, version: db.version, stores: [] }
      if (names.length) {
        const tx = db.transaction(names, "readonly")
        const reads = names.map((n) => {
          const os = tx.objectStore(n)
          const kp = os.keyPath
          return {
            meta: {
              name: n,
              keyPath: Array.isArray(kp) ? [...kp] : (kp as string | null),
              autoIncrement: os.autoIncrement,
              indexes: Array.from(os.indexNames).map((ix) => {
                const index = os.index(ix)
                const ikp = index.keyPath
                return { name: ix, keyPath: Array.isArray(ikp) ? [...ikp] : (ikp as string), unique: index.unique, multiEntry: index.multiEntry }
              }),
            },
            keys: os.getAllKeys(),
            values: os.getAll(),
          }
        })
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onerror = tx.onabort = () => reject(tx.error)
        })
        for (const r of reads) {
          const jobs: Promise<unknown>[] = []
          const keys = r.keys.result as unknown[]
          const values = r.values.result as unknown[]
          const records = keys.map((k, i) => [encodeValue(k, jobs), encodeValue(values[i], jobs)] as [unknown, unknown])
          await Promise.all(jobs)
          size += JSON.stringify(records).length
          if (size > budget) return null
          entry.stores.push({ ...r.meta, records })
        }
      }
      out.push(entry)
    } finally {
      db.close()
    }
  }
  return out
}

/**
 * Базы из сохранения: удалить и создать заново той же версии, записи — в
 * транзакции обновления. Запросы уходят синхронно, до возврата: open игры к той
 * же базе встанет в очередь после них и увидит восстановленное (если игра просит
 * версию ниже сохранённой — получит VersionError, как и в браузере).
 */
export function restoreIdb(idb: IDBFactory, dbs: IdbDb[]): Promise<void> {
  return Promise.all(
    dbs.map(
      (d) =>
        new Promise<void>((resolve, reject) => {
          idb.deleteDatabase(d.name)
          const req = idb.open(d.name, Math.max(1, Math.floor(d.version) || 1))
          req.onupgradeneeded = () => {
            const db = req.result
            try {
              for (const s of d.stores) {
                const os = db.createObjectStore(s.name, {
                  keyPath: s.keyPath === null ? undefined : s.keyPath,
                  autoIncrement: s.autoIncrement,
                })
                for (const ix of s.indexes) os.createIndex(ix.name, ix.keyPath, { unique: ix.unique, multiEntry: ix.multiEntry })
                for (const [k, v] of s.records) {
                  if (s.keyPath === null) os.put(decodeValue(v), decodeValue(k) as IDBValidKey)
                  else os.put(decodeValue(v))
                }
              }
            } catch (err) {
              req.transaction?.abort()
              reject(err)
            }
          }
          req.onsuccess = () => {
            req.result.close()
            resolve()
          }
          req.onerror = () => reject(req.error)
        }),
    ),
  ).then(() => undefined)
}

// Значения IndexedDB (structured clone) ↔ JSON. Обычный JSON — как есть; прочее —
// объект с тегом $t: "u" undefined, "n" NaN/±Infinity/-0, "bi" BigInt, "d" Date,
// "re" RegExp, "ab" ArrayBuffer, "ta" типизированный массив, "dv" DataView,
// "blob" Blob/File, "map", "set", "err" Error, "o" объект со своим ключом $t.
// Бинарное — base64.

const TYPED_ARRAYS = [
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array",
  "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
]

function toB64(bytes: Uint8Array): string {
  let s = ""
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function fromB64(b: string): Uint8Array<ArrayBuffer> {
  const s = atob(b)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

/** Значение → JSON-совместимое. Blob читается асинхронно: его промис — в jobs. Цикл — исключение. */
export function encodeValue(v: unknown, jobs: Promise<unknown>[] = [], seen = new Set<object>()): unknown {
  switch (typeof v) {
    case "string":
    case "boolean":
      return v
    case "number":
      return Number.isFinite(v) && !Object.is(v, -0) ? v : { $t: "n", v: Object.is(v, -0) ? "-0" : String(v) }
    case "bigint":
      return { $t: "bi", v: v.toString() }
    case "undefined":
      return { $t: "u" }
    case "object":
      break
    default:
      throw new TypeError("не клонируется: " + typeof v)
  }
  if (v === null) return null
  const o = v as object
  if (seen.has(o)) throw new TypeError("цикл в значении")
  if (o instanceof ArrayBuffer) return { $t: "ab", b: toB64(new Uint8Array(o)) }
  if (ArrayBuffer.isView(o)) {
    const bytes = new Uint8Array(o.buffer, o.byteOffset, o.byteLength)
    return o instanceof DataView ? { $t: "dv", b: toB64(bytes) } : { $t: "ta", c: o.constructor.name, b: toB64(bytes) }
  }
  if (o instanceof Date) {
    const t = o.getTime()
    return { $t: "d", v: Number.isNaN(t) ? "NaN" : t }
  }
  if (o instanceof RegExp) return { $t: "re", s: o.source, f: o.flags }
  if (typeof Blob === "function" && o instanceof Blob) {
    const out: Record<string, unknown> = { $t: "blob", type: o.type, b: "" }
    if (typeof File === "function" && o instanceof File) {
      out.name = o.name
      out.lastModified = o.lastModified
    }
    jobs.push(
      o.arrayBuffer().then((buf) => {
        out.b = toB64(new Uint8Array(buf))
      }),
    )
    return out
  }
  seen.add(o)
  try {
    if (Array.isArray(o)) return Array.from(o, (x) => encodeValue(x, jobs, seen))
    if (o instanceof Map) return { $t: "map", v: [...o].map(([k, x]) => [encodeValue(k, jobs, seen), encodeValue(x, jobs, seen)]) }
    if (o instanceof Set) return { $t: "set", v: [...o].map((x) => encodeValue(x, jobs, seen)) }
    if (o instanceof Error) return { $t: "err", name: o.name, message: o.message }
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(o)) out[k] = encodeValue((o as Record<string, unknown>)[k], jobs, seen)
    return Object.prototype.hasOwnProperty.call(out, "$t") ? { $t: "o", v: out } : out
  } finally {
    seen.delete(o)
  }
}

export function decodeValue(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map(decodeValue)
  const t = v as Record<string, any>
  switch (t.$t) {
    case "u":
      return undefined
    case "n":
      return Number(t.v)
    case "bi":
      return BigInt(t.v)
    case "d":
      return new Date(t.v === "NaN" ? NaN : t.v)
    case "re":
      return new RegExp(t.s, t.f)
    case "ab":
      return fromB64(t.b).buffer
    case "dv":
      return new DataView(fromB64(t.b).buffer)
    case "ta": {
      const bytes = fromB64(t.b)
      const C = TYPED_ARRAYS.includes(t.c) ? (globalThis as any)[t.c] : null
      return typeof C === "function" ? new C(bytes.buffer, 0, bytes.byteLength / C.BYTES_PER_ELEMENT) : bytes
    }
    case "blob": {
      const bytes = fromB64(t.b)
      return typeof t.name === "string" && typeof File === "function"
        ? new File([bytes], t.name, { type: t.type, lastModified: t.lastModified })
        : new Blob([bytes], { type: t.type })
    }
    case "map":
      return new Map(t.v.map(([k, x]: [unknown, unknown]) => [decodeValue(k), decodeValue(x)]))
    case "set":
      return new Set(t.v.map(decodeValue))
    case "err": {
      const e = new Error(t.message)
      e.name = t.name
      return e
    }
    case "o":
      return decodeObject(t.v)
  }
  return decodeObject(t)
}

function decodeObject(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(o)) out[k] = decodeValue(o[k])
  return out
}

if (typeof window !== "undefined") {
  if (window.top === window) exposeClient()
  else {
    // Сохранение — первым: хранилище должно быть на месте до кода игры.
    setupGameSaveFrame()
    setupGameFrame()
  }
}
