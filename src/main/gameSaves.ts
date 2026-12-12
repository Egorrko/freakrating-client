// Облачные сохранения игр клуба: формат снимка, сопоставление частей с origin
// фреймов, сборка снимка и лимит. Без Electron — проверяется юнит-тестами.
// Фреймы и IPC — src/main/gameSaveHost.ts, чтение и запись хранилища — preload.

import { isGameHost } from "./gameVolume"

/** Версия формата снимка: сайт хранит строку как есть, читает её только клиент. */
export const SAVE_FORMAT = 1
/** Больше — снимок не отдаём (UTF-8 байты строки). */
export const MAX_SAVE_BYTES = 5 * 1024 * 1024

/** Хранилище IndexedDB: значения и ключи — в теговом JSON (encodeValue в preload). */
export interface IdbStore {
  name: string
  keyPath: string | string[] | null
  autoIncrement: boolean
  indexes: Array<{ name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }>
  /** [ключ, значение]; при keyPath ключ — внутри значения, но лежит и здесь. */
  records: Array<[unknown, unknown]>
}
export interface IdbDatabase {
  name: string
  version: number
  stores: IdbStore[]
}

/** Хранилище одного origin игры. idb нет — IndexedDB не трогаем (не читали или не влез). */
export interface SavePart {
  origin: string
  ls: Record<string, string>
  idb?: IdbDatabase[]
}

export interface GameSave {
  v: number
  /**
   * Линия сохранений: случайный id при первом снимке (и после wipe), дальше
   * наследуется. Два игрока с одинаковым хранилищем дают разные строки — журнал
   * клиента не примет чужой снимок за свой.
   */
  id: string
  parts: SavePart[]
}

/** Что фрейм игры получает при загрузке. */
export interface FrameJob {
  /** Очистить localStorage и IndexedDB origin'а до кода игры. */
  wipe: boolean
  /** Подложить; null — ничего. */
  part: SavePart | null
}

export function saveBytes(data: string): number {
  return Buffer.byteLength(data, "utf8")
}

/** Строка сайта → снимок; чужое или битое — null (подкладывать нечего). */
export function parseSave(data: unknown): GameSave | null {
  if (typeof data !== "string" || data === "") return null
  let raw: any
  try {
    raw = JSON.parse(data)
  } catch {
    return null
  }
  if (!raw || raw.v !== SAVE_FORMAT || !Array.isArray(raw.parts)) return null
  const id = typeof raw.id === "string" && raw.id ? raw.id : newSaveId()
  const parts: SavePart[] = []
  for (const p of raw.parts) {
    const origin = normalizeOrigin(p?.origin)
    if (!origin || !p.ls || typeof p.ls !== "object") continue
    const ls: Record<string, string> = {}
    for (const [k, v] of Object.entries(p.ls)) if (typeof v === "string") ls[k] = v
    const part: SavePart = { origin, ls }
    if (Array.isArray(p.idb)) part.idb = p.idb
    parts.push(part)
  }
  return { v: SAVE_FORMAT, id, parts }
}

export function newSaveId(): string {
  return crypto.randomUUID()
}

export function serializeSave(save: GameSave): string {
  return JSON.stringify(save)
}

/** "https://a.b:443" → "https://a.b"; не http(s) и "null" — null. */
export function normalizeOrigin(origin: unknown): string | null {
  if (typeof origin !== "string") return null
  try {
    const u = new URL(origin)
    if (u.protocol !== "https:" && u.protocol !== "http:") return null
    return u.origin
  } catch {
    return null
  }
}

/** Сайт хоста: два последних имени (games.playgama.net → playgama.net); IP и localhost — целиком. */
export function siteOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  if (/^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) return host
  return host.split(".").slice(-2).join(".")
}

/**
 * Адрес верхнего фрейма игры без query и hash: сайт или каталог могут дописать
 * метки (utm, clid) — игра от этого та же. Сначала ищем точное совпадение,
 * этим — только если точного нет.
 */
export function gameUrlKey(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== "https:" && u.protocol !== "http:") return null
    return u.origin + u.pathname
  } catch {
    return null
  }
}

/**
 * Часть снимка для origin фрейма. Правило: тот же origin; иначе — та же схема и
 * порт, и хост отличается только первым именем, а остаток — не голый сайт
 * (v13.games.playgama.net ← v12.games.playgama.net; но gtm.playgama.com не
 * получит playgama.com, а a.itch.io — b.itch.io: там «остаток» — сам сайт);
 * несколько — первая в снимке. Так новая сборка игры с версией в поддомене
 * получает прогресс старой, а соседние сервисы каталога — нет.
 */
export function matchPart(origin: string, parts: readonly SavePart[]): SavePart | null {
  const exact = parts.find((p) => p.origin === origin)
  if (exact) return exact
  let me: URL
  try {
    me = new URL(origin)
  } catch {
    return null
  }
  const rest = buildRest(me.hostname)
  if (!rest) return null
  for (const p of parts) {
    let u: URL
    try {
      u = new URL(p.origin)
    } catch {
      continue
    }
    if (u.protocol === me.protocol && u.port === me.port && buildRest(u.hostname) === rest) return p
  }
  return null
}

/** Хост без первого имени, если остаток длиннее сайта: v12.games.playgama.net → games.playgama.net. */
function buildRest(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  const dot = host.indexOf(".")
  if (dot < 0) return null
  const rest = host.slice(dot + 1)
  return rest !== siteOf(host) && rest.includes(".") ? rest : null
}

/**
 * Фрейм внутри игры, чьё хранилище сохраняем: http(s), не "null"; хост каталога
 * клуба или тот же сайт, что у верхнего фрейма игры. Реклама и счётчики с
 * других сайтов внутри игры — нет.
 */
export function isSaveOrigin(origin: string | null | undefined, topUrl: string): boolean {
  const o = normalizeOrigin(origin)
  if (!o) return false
  const host = new URL(o).hostname
  if (isGameHost(host)) return true
  try {
    return siteOf(new URL(topUrl).hostname) === siteOf(host)
  } catch {
    return false
  }
}

export type SnapshotResult =
  | { kind: "unchanged" }
  | { kind: "ok"; data: string; bytes: number; droppedIdb: boolean }
  | { kind: "tooBig"; bytes: number }

/**
 * Одна игра сайта с момента prepareGameSave. Помнит снимок сайта, какие origin'ы
 * уже получили своё (второй загрузке фрейма не подкладываем: хранилище уже живое),
 * свежие части фреймов и последнюю отданную строку.
 */
export class GameSaveSession {
  readonly game: string
  readonly url: string
  readonly wipe: boolean
  private readonly base: GameSave | null
  private readonly id: string
  private readonly handled = new Set<string>()
  /** Часть снимка сайта → origin, который получил её вместо своей (новая сборка). */
  private readonly superseded = new Set<string>()
  private readonly live = new Map<string, SavePart>()
  /** Подложить не вышло: хранилище origin'а неизвестно какое — в снимке остаётся часть сайта. */
  private readonly frozen = new Set<string>()
  private lastData: string | null

  constructor(opts: { game: string; url: string; data: string | null; wipe?: boolean; base?: string | null }) {
    this.game = opts.game
    this.url = opts.url
    this.wipe = opts.wipe === true
    // base — с чего восстанавливать (снимок сайта или свежее локальное, см. host);
    // lastData — что у сайта уже есть.
    this.base = parseSave(opts.base !== undefined ? opts.base : opts.data)
    this.lastData = opts.data
    this.id = (!this.wipe && this.base?.id) || newSaveId()
  }

  /** Адрес верхнего фрейма — этой игры? */
  matchesUrl(url: string, exactOnly = false): boolean {
    if (url === this.url) return true
    if (exactOnly) return false
    const a = gameUrlKey(url)
    return a !== null && a === gameUrlKey(this.url)
  }

  /** Фрейм origin'а загружается: что сделать до кода игры. Второй раз — ничего. */
  attach(origin: string): FrameJob {
    if (this.handled.has(origin)) return { wipe: false, part: null }
    this.handled.add(origin)
    const found = this.base ? matchPart(origin, this.base.parts) : null
    if (!found) return { wipe: this.wipe, part: null }
    const part: SavePart = { ...found, origin }
    if (found.origin !== origin) this.superseded.add(found.origin)
    // Хранилище origin'а теперь равно части: пока фрейм не прислал своё, она и есть его состояние.
    this.live.set(origin, part)
    return { wipe: this.wipe, part }
  }

  /** Свежая часть от фрейма. idb нет — IndexedDB с прошлого раза не перечитывали: оставляем прежнее. */
  update(origin: string, part: { ls: Record<string, string>; idb?: IdbDatabase[] | null }): void {
    if (this.frozen.has(origin)) return
    const prev = this.live.get(origin)
    const next: SavePart = { origin, ls: part.ls }
    if (part.idb) next.idb = part.idb
    else if (part.idb === undefined && prev?.idb) next.idb = prev.idb
    this.live.set(origin, next)
  }

  /** Восстановление во фрейме упало: не затирать сохранение сайта тем, что получилось. */
  freeze(origin: string): void {
    this.frozen.add(origin)
  }

  /** Снимок: части снимка сайта (кроме вытесненных; после wipe их нет) + живые. */
  build(): GameSave {
    const parts = new Map<string, SavePart>()
    if (this.base && !this.wipe) {
      for (const p of this.base.parts) if (!this.superseded.has(p.origin)) parts.set(p.origin, p)
    }
    for (const [origin, p] of this.live) parts.set(origin, p)
    const list = [...parts.values()]
      .filter((p) => Object.keys(p.ls).length > 0 || (p.idb?.length ?? 0) > 0)
      .sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0))
    return { v: SAVE_FORMAT, id: this.id, parts: list }
  }

  /**
   * Снимок для сайта, если изменился. Не влез в лимит — без IndexedDB; всё равно
   * не влез — не отдаём. Отданное запоминается: следующий раз — только если другое.
   */
  snapshot(limit = MAX_SAVE_BYTES): SnapshotResult {
    const full = this.build()
    let data = serializeSave(full)
    let droppedIdb = false
    if (saveBytes(data) > limit) {
      data = serializeSave({ ...full, parts: full.parts.map(({ idb: _idb, ...p }) => p) })
      droppedIdb = true
    }
    const bytes = saveBytes(data)
    if (bytes > limit) return { kind: "tooBig", bytes }
    if (data === this.lastData) return { kind: "unchanged" }
    this.lastData = data
    return { kind: "ok", data, bytes, droppedIdb }
  }

  /** Что сейчас у сайта (для журнала). */
  get delivered(): string | null {
    return this.lastData
  }
}
