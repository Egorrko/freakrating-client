// Облачные сохранения игр клуба: какие фреймы окна мира — какая игра, раздача
// сохранений фреймам при загрузке, снимки раз в 60 с и при выгрузке, журнал на диске.
// Логика снимка — gameSaves.ts, чтение и запись хранилища — preload (во фрейме игры).
import type { BrowserWindow, IpcMainEvent, WebFrameMain } from "electron"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  GameSaveSession,
  MAX_SAVE_BYTES,
  isSaveOrigin,
  normalizeOrigin,
  saveBytes,
  type FrameJob,
  type IdbDatabase,
} from "./gameSaves"

export const COLLECT_EVERY_MS = 60_000
/** Сколько ждать ответов фреймов на сбор. */
const COLLECT_TIMEOUT_MS = 5_000
/** Фреймы игры выгружаются вместе — один снимок на всех. */
const FINAL_DEBOUNCE_MS = 300
const MAX_SESSIONS = 20
const MAX_GAME_LEN = 200

interface Bound {
  id: number
  s: GameSaveSession
  /** frameTreeNodeId верхнего фрейма игры: переживает навигацию и смену процесса. */
  node: number | null
  /** Снимок сайта при prepare: журнал считает его предком своих снимков. */
  given: string | null
  finalTimer: NodeJS.Timeout | null
}

interface LiveFrame {
  session: Bound
  origin: string
  frame: WebFrameMain
}

interface Journal {
  /** sha256 снимков-предков latest: что сайт давал при prepare и что клиент отдавал (последние 20). */
  emitted: string[]
  /** Последний снимок, собранный клиентом. */
  latest: string
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex")
const frameKey = (f: WebFrameMain): string => `${f.processId}:${f.frameToken}`

export class GameSaveHost {
  private sessions: Bound[] = []
  private frames = new Map<string, LiveFrame>()
  private nextId = 1
  private nextReq = 1
  private pending = new Map<number, { left: Set<string>; done: () => void }>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly opts: {
      window: () => BrowserWindow | null
      /** Папка журнала: userData/game-saves. */
      dir: string
      log?: (msg: string) => void
    },
  ) {}

  start(): void {
    this.timer ??= setInterval(() => void this.collectAll(), COLLECT_EVERY_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private log(msg: string): void {
    ;(this.opts.log ?? console.log)(`[gameSaves] ${msg}`)
  }

  // ---------- от сайта ----------

  /**
   * prepareGameSave: запомнить игру до `iframe.src = url`. Журнал: если сайт отдаёт
   * снимок, который клиент сам ему отдавал, а локально есть новее (игру закрыли
   * вместе с клиентом, снимок не дошёл), подкладываем новее и потом отдаём его сайту.
   */
  prepare(game: unknown, url: unknown, data: unknown, wipe: boolean): void {
    if (typeof game !== "string" || game === "" || game.length > MAX_GAME_LEN) throw new TypeError("game: непустая строка")
    if (typeof url !== "string" || !normalizeOrigin(url)) throw new TypeError("url: http(s)-адрес")
    if (data !== null && typeof data !== "string") throw new TypeError("data: строка или null")
    if (typeof data === "string" && saveBytes(data) > MAX_SAVE_BYTES) throw new RangeError("data больше 5 МБ")

    const old = this.sessions.find((b) => b.s.game === game)
    if (old) this.flush(old)
    this.sessions = this.sessions.filter((b) => b !== old)

    let base: string | null | undefined
    if (wipe) this.dropJournal(game)
    else if (data) {
      const j = this.readJournal(game)
      if (j && j.latest !== data && j.emitted.includes(sha(data))) {
        base = j.latest
        this.log(`${game}: локальный снимок новее сайта — подкладываем его`)
      }
    }
    const bound: Bound = {
      id: this.nextId++,
      s: new GameSaveSession({ game, url, data, wipe, base }),
      node: null,
      given: data,
      finalTimer: null,
    }
    this.sessions.push(bound)
    if (this.sessions.length > MAX_SESSIONS) this.sessions.shift()
  }

  // ---------- фреймы ----------

  /** did-start-navigation подфрейма: верхний фрейм игры начинает грузить её адрес. */
  onNavigation(url: string, frame: WebFrameMain | null, isMainFrame: boolean): void {
    if (isMainFrame || !frame) return
    const b = this.sessionForUrl(url)
    if (!b) return
    for (const other of this.sessions) if (other.node === frame.frameTreeNodeId) other.node = null
    b.node = frame.frameTreeNodeId
  }

  /** Фрейм игры (preload, до кода игры): что подложить. Не игра — null. */
  attach(e: IpcMainEvent): FrameJob | null {
    const frame = e.senderFrame
    if (!frame || !frame.parent) return null
    const b = this.sessionOf(frame)
    if (!b || !isSaveOrigin(frame.origin, b.s.url)) return null
    const origin = normalizeOrigin(frame.origin)!
    this.frames.set(frameKey(frame), { session: b, origin, frame })
    const job = b.s.attach(origin)
    if (job.wipe || job.part) {
      this.log(`${b.s.game}: ${origin} — ${job.wipe ? "очистка" : ""}${job.wipe && job.part ? " и " : ""}${job.part ? "сохранение" : ""}`)
    }
    return job
  }

  /** Часть от фрейма: ответ на сбор (req) или выгрузка (final). */
  part(e: IpcMainEvent, msg: unknown): void {
    const frame = e.senderFrame
    if (!frame) return
    const key = frameKey(frame)
    const live = this.frames.get(key)
    const m = msg as { req?: unknown; final?: unknown; part?: { ls?: unknown; idb?: unknown } | null }
    if (live && m?.part && m.part.ls && typeof m.part.ls === "object") {
      const ls: Record<string, string> = {}
      for (const [k, v] of Object.entries(m.part.ls as object)) if (typeof v === "string") ls[k] = v
      const idb = Array.isArray(m.part.idb) ? (m.part.idb as IdbDatabase[]) : m.part.idb === null ? null : undefined
      if (idb === null) this.log(`${live.session.s.game}: IndexedDB ${live.origin} не влезла в лимит — без неё`)
      live.session.s.update(live.origin, { ls, idb })
    }
    if (typeof m?.req === "number") {
      const p = this.pending.get(m.req)
      if (p) {
        p.left.delete(key)
        if (p.left.size === 0) p.done()
      }
    }
    if (m && (m as { restoreFailed?: unknown }).restoreFailed === true && live) {
      this.log(`${live.session.s.game}: ${live.origin} — сохранение не подложилось, в снимке остаётся прежнее`)
      live.session.s.freeze(live.origin)
    }
    if (m?.final === true && live) {
      this.frames.delete(key)
      const b = live.session
      if (b.finalTimer) clearTimeout(b.finalTimer)
      b.finalTimer = setTimeout(() => {
        b.finalTimer = null
        this.flush(b)
      }, FINAL_DEBOUNCE_MS)
    }
  }

  /** Раз в 60 с: свежие части всех живых фреймов игр, снимок — если изменился. */
  async collectAll(timeoutMs = COLLECT_TIMEOUT_MS): Promise<void> {
    this.prune()
    const bySession = new Map<Bound, LiveFrame[]>()
    for (const f of this.frames.values()) bySession.set(f.session, [...(bySession.get(f.session) ?? []), f])
    await Promise.all(
      [...bySession].map(async ([b, frames]) => {
        const req = this.nextReq++
        await new Promise<void>((resolve) => {
          const left = new Set(frames.map((f) => frameKey(f.frame)))
          const t = setTimeout(done, timeoutMs)
          function done(): void {
            clearTimeout(t)
            resolve()
          }
          this.pending.set(req, { left, done })
          for (const f of frames) {
            try {
              f.frame.send("fc:save:collect", req)
            } catch {
              left.delete(frameKey(f.frame))
            }
          }
          if (left.size === 0) done()
        })
        this.pending.delete(req)
        this.flush(b)
      }),
    )
  }

  /** Собрать снимок игры и отдать сайту, если изменился; журнал — на диск. */
  private flush(b: Bound): void {
    const r = b.s.snapshot()
    if (r.kind === "unchanged") return
    if (r.kind === "tooBig") {
      this.log(`${b.s.game}: снимок ${r.bytes} Б больше лимита ${MAX_SAVE_BYTES} Б — не отдаём`)
      return
    }
    if (r.droppedIdb) this.log(`${b.s.game}: с IndexedDB больше лимита — снимок без неё`)
    this.log(`${b.s.game}: снимок ${r.bytes} Б`)
    this.writeJournal(b.s.game, r.data, b.given)
    const w = this.opts.window()
    if (w && !w.isDestroyed()) w.webContents.send("fc:gameSave", { game: b.s.game, data: r.data })
  }

  /** Есть запущенные игры с сохранениями. */
  hasLiveFrames(): boolean {
    this.prune()
    return this.frames.size > 0
  }

  /** Выход из клиента: что успели собрать — в снимок и журнал. */
  flushAll(): void {
    for (const b of this.sessions) {
      if (b.finalTimer) clearTimeout(b.finalTimer)
      b.finalTimer = null
      this.flush(b)
    }
  }

  private prune(): void {
    for (const [key, f] of this.frames) {
      let gone = true
      try {
        gone = f.frame.isDestroyed() || f.frame.detached
      } catch {}
      if (gone || !this.sessions.includes(f.session)) this.frames.delete(key)
    }
  }

  private sessionForUrl(url: string): Bound | null {
    for (const exact of [true, false]) {
      for (let i = this.sessions.length - 1; i >= 0; i--) {
        if (this.sessions[i].s.matchesUrl(url, exact)) return this.sessions[i]
      }
    }
    return null
  }

  /** Игра фрейма: ближайший предок (или он сам) — верхний фрейм игры. */
  private sessionOf(frame: WebFrameMain): Bound | null {
    const chain: WebFrameMain[] = []
    for (let f: WebFrameMain | null = frame; f && f.parent; f = f.parent) chain.push(f)
    for (const f of chain) {
      const b = this.sessions.findLast((s) => s.node === f.frameTreeNodeId)
      if (b) return b
    }
    // did-start-navigation не застали (или предок не навигировал): по адресу.
    for (const f of chain) {
      const b = this.sessionForUrl(f.url)
      if (b && (b.node === null || !this.nodeAlive(b.node))) {
        b.node = f.frameTreeNodeId
        return b
      }
    }
    return null
  }

  private nodeAlive(node: number): boolean {
    const w = this.opts.window()
    if (!w || w.isDestroyed()) return false
    return w.webContents.mainFrame.framesInSubtree.some((f) => f.frameTreeNodeId === node)
  }

  // ---------- журнал ----------

  private journalPath(game: string): string {
    return join(this.opts.dir, sha(game).slice(0, 32) + ".json")
  }

  private readJournal(game: string): Journal | null {
    try {
      const j = JSON.parse(readFileSync(this.journalPath(game), "utf8"))
      if (typeof j?.latest === "string" && Array.isArray(j.emitted)) return j
    } catch {}
    return null
  }

  /** latest — снимок; emitted — его предки и он сам: снимок сайта при prepare и всё, что отдавали. */
  private writeJournal(game: string, data: string, given: string | null): void {
    const prev = this.readJournal(game)
    const add = [given, data].filter((s): s is string => s !== null).map(sha)
    const emitted = [...(prev?.emitted ?? []).filter((h) => !add.includes(h)), ...add].slice(-20)
    const path = this.journalPath(game)
    try {
      mkdirSync(this.opts.dir, { recursive: true })
      writeFileSync(path + ".tmp", JSON.stringify({ emitted, latest: data } satisfies Journal))
      renameSync(path + ".tmp", path)
    } catch (err) {
      this.log(`журнал ${game}: ${String(err)}`)
    }
  }

  private dropJournal(game: string): void {
    rmSync(this.journalPath(game), { force: true })
  }
}
