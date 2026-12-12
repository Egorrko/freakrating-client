# `window.freakClient` — API клиента для страницы мира

Клиент отдаёт странице узкое API через preload (`src/preload/preload.ts`).
Есть только в окне клиента и только на своих адресах (`freakrating.lol`,
поддомены, дев-адрес из `--url=`). В обычном браузере `window.freakClient`
нет — сайт проверяет так:

```ts
const fc = window.freakClient
if (fc && fc.apiVersion >= 1) { /* мы в клиенте */ }
```

## Версия

| Поле | Тип | Что |
|---|---|---|
| `apiVersion` | `number` | Версия контракта, сейчас `1`. Несовместимые изменения поднимают её; новые методы добавляются без подъёма — проверяйте `typeof fc.метод === "function"`. |
| `clientVersion` | `string` | Версия клиента (`package.json`), например `"0.1.0"`. |
| `platform` | `"win32" \| "linux" \| "darwin"` | ОС. |
| `escapeGesture` | `true` \| нет | Esc даёт странице пользовательскую активацию (см. ниже). Появилось после 0.2.0 без подъёма `apiVersion`: у старых клиентов поля нет. |

## Esc и захват мыши

В браузере Esc не считается пользовательской активацией: после Esc
`requestPointerLock()` без клика отклоняется (`NotAllowedError`), поэтому из
паузы в мир возвращаются только кликом. В клиенте каждое нажатие и отпускание
Esc сначала даёт странице активацию, а потом доходит до неё обычным
`keydown`/`keyup` (`isTrusted`, порядок сохранён). Значит, в обработчике Esc и
ещё ~5 с после него можно снова захватить мышь — например, закрыть паузу вторым
Esc.

Ограничения Chromium, которые остаются:

- Esc при захваченной мыши (без Keyboard Lock) Chromium обрабатывает сам: снимает
  захват, а `keydown` до страницы не доходит — доходит только `keyup`. Первый
  Esc всё так же открывает паузу через `pointerlockchange`.
- Сразу после такого снятия Chromium ~1,25 с отказывает в захвате даже с
  активацией (`pointerlockerror`, «cannot be acquired immediately after the user
  has exited the lock»). Отказали в этом окне — повторите позже: активации от Esc
  хватает на 5 с.
- Если захват снят страницей (`exitPointerLock()`, например в полном экране с
  `navigator.keyboard.lock()`), этой задержки нет.
- Захват, полученный, пока Esc ещё нажат, Chromium снимет на отпускании Esc (а
  `keyup` съест). Просите захват на `keyup` Esc, а не на `keydown`.
- Keyboard Lock (`navigator.keyboard.lock(["Escape"])`) в окне не действует:
  промис выполняется, но Esc при захвате мыши всё равно снимает захват. Работает
  только в полном экране.

## События

Все подписки возвращают функцию отписки. Ошибка в колбэке не ломает клиент
(пишется в консоль страницы).

### `onPtt(cb: (state: "down" | "up") => void): () => void`

Рация глобальной клавишей: `"down"` — нажали, `"up"` — отпустили. Приходит и
когда окно в фокусе, и в фоне. Автоповтор клавиши отфильтрован: `down` и `up`
строго чередуются.

Клавишу выбирает игрок в настройках клиента (по умолчанию F8), это не клавиша
рации мира (V). Когда окно в фокусе, страница видит и свою клавишу — сайту
стоит считать рацию нажатой, если нажата любая из двух.

Источник — системный хук (Windows, Linux/X11) или бинды композитора (Linux/
Wayland, см. README). Есть ли он вообще — `getSettings().ptt.available`.

### `onCrashRecovered(cb: (info: CrashRecovered) => void): () => void`

Клиент перезагрузил мир после падения: GPU-процесс, процесс страницы или
страница не отвечала 10 с. Мир открывается на том же адресе, что был до
падения. Если событие пришло до подписки — колбэк вызовется сразу при
подписке (один раз за загрузку страницы).

```ts
interface CrashRecovered {
  at: string            // ISO-время падения
  kind: "renderer" | "gpu" | "unresponsive"
  reason: string        // reason из Electron: "crashed", "killed", "oom", "launch-failed"…
  exitCode?: number
  url?: string          // адрес, на который вернули
  streak: number        // падений подряд (сбрасывается после 5 минут без падений)
}
```

После двух падений подряд клиент сам предлагает другой графический режим
(диалог клиента) — сайту делать это не нужно, но можно показать своё.

### `onSettingsChanged(cb: (settings: ClientSettings) => void): () => void`

Игрок поменял что-то в окне настроек клиента. Формат — как у `getSettings()`.

### `onWindowVisibility(cb: (hidden: boolean) => void): () => void`

Окно свернули или спрятали в трей (`true`) и вернули (`false`). Фоновый
троттлинг в клиенте выключен, поэтому Page Visibility в свёрнутом окне врёт:
`document.hidden` остаётся `false`, `requestAnimationFrame` идёт ~60 раз в
секунду, и мир рисует кадры в никуда. По этому событию страница перестаёт
рисовать; голос, рация и сеть работают дальше.

Приходит только при смене. Если окно уже спрятано к моменту подписки (или
страница перезагрузилась в спрятанном окне) — колбэк сразу получит `true`.
Появилось после 0.1.1 без подъёма `apiVersion`: проверяйте
`typeof fc.onWindowVisibility === "function"`.

## Методы

### `setPresence(presence: Presence | null): void`

Статус в Discord. `null` — убрать. Если в клиенте не задан Discord client id
или Discord не запущен — молча ничего. Строки обрезаются до 128 символов,
неизвестные поля отбрасываются. Discord ограничивает частоту обновлений (~1 раз
в 15 с) — слать при смене состояния, не каждый кадр.

```ts
interface Presence {
  details?: string          // верхняя строка: "Во дворе"
  state?: string            // нижняя: "Монополия · 3 из 4"
  startTimestamp?: number   // мс Unix: таймер «прошло»
  partySize?: number
  partyMax?: number
  largeImageText?: string   // подсказка у картинки (по умолчанию "FreakRating")
  buttonLabel?: string      // кнопка в карточке, ≤32 символа
  buttonUrl?: string        // только https://freakrating.lol/…
}
```

### `getDiagnostics(): Promise<Diagnostics>`

Всё для отчёта «У меня лагает». Большой объект (десятки КБ из-за `gpuInfo`),
поля:

| Поле | Что |
|---|---|
| `collectedAt` | ISO-время |
| `client` | `{ version, packaged, uptimeSec }` |
| `versions` | `{ electron, chrome, node, v8 }` |
| `os` | `{ platform, arch, release, version, cpu, cpuCount, totalMemMb, freeMemMb, session }` |
| `gpuFeatureStatus` | `app.getGPUFeatureStatus()`: `webgl`, `gpu_compositing`, … → `"enabled"`, `"disabled_software"`… |
| `gpuInfo` | `app.getGPUInfo("complete")`: `gpuDevice[]` (vendorId, deviceId, driverVersion, active), `auxAttributes` (glRenderer, glVersion, …) |
| `appMetrics` | `app.getAppMetrics()`: процессы (`Browser`, `GPU`, `Tab`, `Utility`) с `cpu.percentCPUUsage` и `memory.workingSetSize` (КБ). CPU считается от прошлого вызова. |
| `crashes` | последние падения за сессию (как `CrashRecovered` без `streak`) |
| `crashDumps` | `{ dir, files: [{ name, bytes, at }] }` — локальные дампы, никуда не отправляются |
| `graphics` | `getSettings()` + `switches` — флаги Chromium, с которыми запущен клиент |
| `crashStreak` | падений подряд сейчас |
| `discord` | `{ enabled, connected, presence }` |
| `url` | текущий адрес мира |

### `getSettings(): Promise<ClientSettings>`

```ts
interface ClientSettings {
  graphicsBackend: "auto" | "d3d11" | "vulkan" | "gl"   // сохранённый
  activeGraphicsBackend: string    // с которым клиент запущен сейчас
  availableBackends: Array<{ id: string; label: string }>  // что есть на этой ОС
  restartRequired: boolean         // сохранённый ≠ активный
  preferDiscreteGpu: boolean
  ptt: {
    available: boolean             // слышим ли клавишу в фоне
    mechanisms: Array<"uiohook" | "fifo">
    binding: { type: "key" | "mouse"; label: string } | null
    fifoPath: string | null        // Linux: канал для биндов композитора
    error: string | null
  }
  discord: { enabled: boolean; connected: boolean }
}
```

### `setGraphicsBackend(backend: string): Promise<ClientSettings | null>`

Сохранить графический бэкенд. Применится после `relaunch()`. Неизвестный или
недоступный на этой ОС — `null`, ничего не меняется.

### `relaunch(): Promise<void>`

Перезапустить клиент. Мир откроется на текущем адресе. Спрашивать игрока —
дело страницы.

### `openSettings(): Promise<void>`

Открыть окно настроек клиента (то же, что Ctrl+, или трей → «Настройки»).

## Показ экрана

Поля и методы появились после 0.3.0 без подъёма `apiVersion`. У старых
клиентов `screenShare` нет — там `getDisplayMedia` всегда отклоняется.

| Поле | Тип | Что |
|---|---|---|
| `screenShare` | `true` \| нет | `getDisplayMedia` работает: клиент покажет окно выбора. На Linux/Wayland — системное окно портала, на Windows и X11 — своё с превью. |
| `screenAudio` | `"loopback" \| "virtual-mic" \| "none"` | Где звук показа: `"loopback"` (Windows) — уже в дорожке `getDisplayMedia`, звук системы без звука самого клиента; `"virtual-mic"` (Linux) — отдельно, через `startScreenAudio`; `"none"` — звука нет. |

Звук самого клиента (мир, голоса) в показ не попадает ни на одной ОС —
иначе зрители слышат себя эхом.

### `startScreenAudio(): Promise<{ deviceLabel: string } | null>`

Linux: сводит звук всех программ, кроме клиента, в виртуальный микрофон
(venmic, PipeWire) и возвращает его метку (`"vencord-screen-share"`). Страница
находит устройство по метке в `enumerateDevices()` (появляется не сразу — ждите
до ~1 с) и берёт его `getUserMedia` с `echoCancellation`, `noiseSuppression`,
`autoGainControl: false`. `null` — нельзя: не Linux, нет PipeWire.

### `stopScreenAudio(): Promise<void>`

Показ кончился — разобрать микрофон. Перезагрузка страницы разбирает его сама.

## Громкость игр клуба

Появилось после 0.4.1 без подъёма `apiVersion`: проверяйте
`typeof fc.setGameVolume === "function"`.

Игры компьютерного клуба идут в `<iframe>` с чужих сайтов, и браузер не даёт
странице менять их громкость. Клиент ставит во фреймы игр свой регулятор: до
кода игры, на любой глубине вложенности (Playgama: `playgama.com/export/game/…`
→ `<игра>.games.playgama.net`). Хосты — каталоги клуба с поддоменами:
`playgama.com`, `playgama.net`, `gamepix.com`, `playkovo.com`,
`playkovo-cdn.com`, `itch.io`, `itch.zone`, `hwcdn.net`
(`src/main/gameVolume.ts`). Через регулятор идёт весь звук игры: Web Audio —
через общий `GainNode` перед `destination`, `<audio>`/`<video>` — громкость
умножается (игра видит свою). Игре ничего не открывается: ни `freakClient`, ни
сам регулятор.

| Поле | Тип | Что |
|---|---|---|
| `gameVolume` | `number` | Громкость игр, `0..1`, сохранённая в клиенте, — на момент загрузки страницы (по умолчанию `1`). Поле не живое: после `setGameVolume` текущее — то, что вернул его промис. |

### `setGameVolume(volume: number): Promise<number | null>`

Громкость всех игр клуба в окне мира, `0..1` (вне диапазона — обрезается до
края). Применяется сразу и к уже запущенным играм, и к тем, что откроются
потом; помнится в настройках клиента между запусками. Промис — сохранённое
значение; не число — `null`, ничего не меняется. Звать можно на каждое
движение ползунка: на диск клиент пишет последнее значение раз в 0,5 с.

Не регулируется: звук фреймов с других хостов внутри игры (например,
рекламных сетей) и same-origin `about:blank`, до которого игра добралась
только через `window.frames`, минуя `contentWindow`.

## Что клиент делает сам, без API

- Звук без клика (autoplay), без фонового троттлинга таймеров и рендера.
- Микрофон, камера, pointer lock, полный экран, Keyboard Lock — разрешены своим
  адресам без вопросов.
- Ctrl+R, F5, Ctrl+W, Ctrl+T, зум — не действуют (у окна нет меню). Сами
  клавиши до страницы доходят.
- Закрытие окна на `/world…` — с подтверждением.
- Ссылки на чужие сайты и `target=_blank` — в системный браузер.
