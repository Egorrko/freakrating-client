// Громкость игр компьютерного клуба: какие фреймы — игры и какое значение допустимо.
// Сам регулятор живёт в preload (installGameVolume): он исполняется в фрейме игры.

/**
 * Хосты каталогов клуба (с поддоменами). Игры Playgama лежат во фрейме внутри
 * фрейма: `playgama.com/export/game/…` → `<игра>.games.playgama.net`; itch —
 * `itch.io/embed-upload/…` → `html-classic.itch.zone` (старые — `*.ssl.hwcdn.net`).
 */
export const GAME_HOSTS = [
  "playgama.com",
  "playgama.net",
  "gamepix.com",
  "playkovo.com",
  "playkovo-cdn.com",
  "itch.io",
  "itch.zone",
  "hwcdn.net",
]

export function isGameHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return GAME_HOSTS.some((h) => host === h || host.endsWith("." + h))
}

/**
 * Фрейм — игра клуба? Берём origin фрейма: у about:blank и srcdoc внутри игры он
 * унаследован от игры. "null" (sandbox без allow-same-origin) и не http(s) — нет.
 */
export function isGameOrigin(origin: string | undefined | null): boolean {
  if (!origin) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  return (url.protocol === "https:" || url.protocol === "http:") && isGameHost(url.hostname)
}

/** 0..1; не число — null (значение не меняем). */
export function clampVolume(v: unknown): number | null {
  if (typeof v !== "number" || Number.isNaN(v)) return null
  return Math.min(1, Math.max(0, v))
}
