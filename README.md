# lite-vkvideo

> **Статус разработки.** Публичный API и стратегия получения превью могут измениться до стабильного релиза.

Лёгкий [web component](https://developer.mozilla.org/en-US/docs/Web/API/Web_components) для встраивания [VK Video](https://dev.vk.com/ru/widgets/video). Сначала виден тёмный кадр и кнопка воспроизведения. Iframe `https://vk.ru/video_ext.php` появляется по клику, а также сам, когда элемент попадает в зону видимости и стоит `autoload`, `short` или `autopause`.

Класс называется `LiteVKVideoEmbed`. Если элемент `lite-vkvideo` ещё не зарегистрирован, модуль регистрирует его сам.

```js
import { LiteVKVideoEmbed } from '@siverus21/lite-vkvideo';
```

## Установка

```sh
npm i @siverus21/lite-vkvideo
```

```html
<script type="module" src="./node_modules/@siverus21/lite-vkvideo/lite-vkvideo.js"></script>
```

## Быстрый старт

```html
<lite-vkvideo
  oid="-227034863"
  videoid="456239527"
  hash="99fae216cf20dcdc"
  poster="https://sun9-65.vkuserphoto.ru/s/v1/ig2/5pDGnKUcH8_fyoY0tNU2E6YUg8PvBH8aTCxNGGI2gIEIBzyxkjPgOA2GkzWyAz88K0NTueEE3Br-3Ti1WZvjhOv4hysIIA.jpg?quality=96&size=1024x576"
  videotitle="Jazz Relaxing Music at Cozy Winter Coffee Shop Ambience"
  hd="2"
></lite-vkvideo>
```

`oid`, `videoid` и `hash` берутся из кода экспорта видео во VK. После санитайзера `oid` — необязательный минус и до 16 цифр, `videoid` — до 16 цифр, `hash` — 1–64 символа `[a-zA-Z0-9]`. Неподошедшее значение становится пустым и в URL не попадает. Если после этого нет `oid` или `videoid`, клик iframe не создаёт.

Клик по фасаду вызывает `preventDefault()` и `stopPropagation()`. При пустых id компонент шлёт событие `lite-vkvideo-error` (`bubbles`, `composed`) с `detail.reason === "missing-ids"`.

У свойств есть сеттеры в атрибуты: `oid`, `videoId` (`videoid`), `hash`, `videoTitle`, `videoPlay`, `poster`, `hd`, `loop`, `mute`, `unmute`, `jsApi`, `autoLoad`, `autoPause`, `short`, `params`. Для флагов `false` и `null` снимают атрибут, `true` ставит атрибут без значения.

## Превью (poster)

У VK нет URL превью, который компонент считает сам в браузере. Прямое чтение `video_ext.php` из страницы упирается в CORS.

| Вариант | Поведение |
|---------|-----------|
| Атрибут `poster` | `http:` или `https:` до 2048 символов. Относительный адрес собирается от страницы. Прокси не вызывается |
| Без `poster`, есть `oid` и `videoid` | `GET /vk-poster` на том же origin |
| Нет ни URL, ни валидных id, либо прокси не вернул картинку | Тёмный кадр и кнопка Play. Iframe по клику грузится как обычно |

Запрос превью уходит, когда элемент ближе 200px к viewport (`IntersectionObserver`, `rootMargin: 200px`). Если `IntersectionObserver` нет, запрос уходит сразу. Одинаковые ролики делят один запрос, пока он ещё идёт. Ответ длиннее 100000 символов отбрасывается. Сам `fetch` обрывается через 5 с и идёт с `priority: "low"`.

Картинка показывается после её `load`. Ошибка загрузки и таймаут 8 с снимают `src` и удаляют ключ из `sessionStorage`. Успешный URL пишется в `sessionStorage` этой вкладки:

- с атрибутом `poster`: `lite-vkvideo-poster:attr:` + URL
- с прокси: `lite-vkvideo-poster:` + `oid_videoid_hash`

URL из прокси и из `sessionStorage` остаётся только если хост — сам или поддомен одного из: `vk.ru`, `vk.com`, `vk.me`, `vkuservideo.net`, `userapi.com`, `okcdn.ru`, `mycdn.me`, `vkvideo.ru`. Атрибут `poster` этим списком не ограничен.

Смена `oid`, `videoid`, `hash` или `poster` сбрасывает текущую картинку и, если элемент рядом с экраном, запрашивает превью заново.

```html
<lite-vkvideo oid="…" videoid="…" hash="…" poster="https://cdn.example/preview.jpg"></lite-vkvideo>

<!-- превью через same-origin /vk-poster -->
<lite-vkvideo oid="…" videoid="…" hash="…"></lite-vkvideo>
```

### Прокси превью (`vk-poster.mjs`)

Модуль на Node.js, только стандартная библиотека. Он забирает HTML `https://vk.ru/video_ext.php` и ищет в нём URL с `getVideoPreview` на доверенном хосте. Предпочитает адрес с `fn=vid_w`, затем `fn=vid_x`, иначе берёт последний найденный.

```
GET /vk-poster?oid=&id=&hash=
→ 200 { "url": "https://…" }          Cache-Control: public, max-age=3600
→ 400 { "error": "invalid oid|id|hash" }
→ 404 { "url": null, "error": "poster not found" }
→ 502 { "error": "…" }
```

`404` значит, что в HTML не нашлось такого URL. Для ролика из демо так сейчас и есть.

```sh
npm run poster
# либо:
node node_modules/@siverus21/lite-vkvideo/vk-poster.mjs
```

Без `--demo` слушается порт `8002`, если не задан `PORT`. Отдаётся только `/vk-poster`.

```js
import { resolvePoster, handlePosterRequest } from '@siverus21/lite-vkvideo/vk-poster';

const { status, body } = await resolvePoster({ oid, id, hash });
// либо: await handlePosterRequest(req, res);
```

Эндпоинт должен быть на том же origin, что и страница, либо проксироваться на `/vk-poster`.

## Атрибуты виджета VK

Iframe всегда открывает `https://vk.ru/video_ext.php`. На iframe стоит атрибут `credentialless`.

| Атрибут | Query VK | Что попадает в URL |
|---------|----------|--------------------|
| `oid` | `oid` | Санитизированный id владельца. Для сообщества он отрицательный |
| `videoid` | `id` | Санитизированный id видео |
| `hash` | `hash` | Ключ доступа, если прошёл санитайзер |
| `hd` | `hd` | Только `1`, `2`, `3` или `4`. Другое значение не пишется |
| `autoplay` | `autoplay` | См. ниже. `0` и `false` выключают автозапуск |
| `loop` | `loop` | Пустой атрибут даёт `loop=1`. `0` и `false` — нет |
| `mute` | `muted` | `muted=1`. При одновременном `unmute` побеждает `mute` |
| `unmute` | `muted` | `muted=0`, если нет включённого `mute` |
| `jsapi` | `js_api` | `js_api=1` и загрузка `https://vk.ru/js/api/videoplayer.js` |
| `t` | `t` | Таймкод или число секунд, если нет `videostartat` |
| `videostartat` | `t` | Секунды. Если атрибут есть, он один задаёт и URL, и `seek`; `t` не используется |
| `poster` | — | Картинка превью, в query плеера не входит |

`mute` и `unmute` сами по себе скрипт плеера не грузят. Для `muted` хватает query. `VK.VideoPlayer` создаётся только при `jsapi` или `autopause`. Если плеер уже создан ради них, `mute` вызывает `mute()`, `unmute` — `unmute()`: сразу и ещё раз на событии `inited`.

Время старта одно. Есть `videostartat` — секунды режутся до `86400 * 24`, в URL уходит короткая форма без нулевых кусков: `5s`, `1m30s`, `1h2m3s`. Атрибут есть, но значение не положительное число — параметра `t` нет, даже если задан `t`. Иначе берётся таймкод `t` вида `1h2m3s` (части `h` / `m` / `s` необязательны, но хотя бы одна нужна) и в URL остаётся как написан, пока секунды не упираются в тот же потолок. Иначе числовой `t` до 7 цифр тоже приводится к короткой форме. `seek` вызывается только когда плеер и так создаётся и секунды больше 0: один раз, на `inited`, `started` или `timeupdate`. Если `currentTime` уже в пределах 1.25 с от цели, `seek` не вызывается.

Автозапуск:

- Клик по фасаду: `autoplay=1`, если атрибут `autoplay` не выключен.
- Появление в зоне видимости (`autoload`, `short`, `autopause`): `autoplay=0`, если в query нет `muted=1`.
- Видимость и `muted=1`: `autoplay=1`, когда включён атрибут `autoplay` или это `short`. Один только `mute` без них оставляет `autoplay=0`.
- Если другой подключённый элемент уже поставлен как играющий с `autoplay=1`, следующий iframe из observer получает `autoplay=0`.
- У вставленного iframe с `autoplay=1` остальные экземпляры на странице получают `pause()`, если у них уже есть плеер.

`params` дописывается в query. Строка длиннее 1024 символов игнорируется. Ключ — `[a-z][a-z0-9_]{0,63}`, значение обрезается до 256 символов, перевод строки выкидывается. Ключи `oid`, `id`, `hash`, `hd`, `t`, `autoplay`, `loop`, `muted`, `js_api` не перезаписываются.

## Атрибуты компонента

Пустой атрибут включает флаг. `0` и `false` (без учёта регистра) выключают. Это относится к `loop`, `mute`, `unmute`, `jsapi`, `autoload`, `autopause`, `short`. У `autoplay` нет такого «выключено по отсутствию»: отсутствие атрибута оставляет правила из таблицы выше.

| Атрибут | Описание |
|---------|----------|
| `videotitle` | Текст над превью. Без атрибута блок заголовка пустой. В `aria-label` кнопки и в `title` хоста без него подставляется `Video` |
| `videoplay` | Подпись кнопки. По умолчанию `Play`. Имя кнопки: `videoplay` + `: ` + заголовок |
| `params` | Дополнительная query-строка, правила выше |
| `autoload` | Когда элемент виден, вставить iframe |
| `autopause` | Вставить iframe, когда элемент виден; `js_api=1`. Пауза при доле видимости меньше `0.25`. Если паузу поставила именно видимость, при возврате к доле `0.25` и выше вызывается `play()`, пока играющим не числится другой элемент |
| `short` | Кадр 9:16 (`--lite-vkvideo-aspect-ratio-short`, иначе `9 / 16`) и `loop=1`. Без `mute` и без `unmute` в query ещё `muted=1`. `unmute` без `mute` даёт `muted=0`. Тоже вставляет iframe при появлении в зоне видимости |
| `border` | Нет атрибута — рамки нет. Пусто, `true` или `1` — рамка по умолчанию из стилей. Иначе значение проверяется и пишется в `--lite-vkvideo-border` |

Обычный кадр — `16 / 9`, его можно сменить через `--lite-vkvideo-aspect-ratio`.

Пока iframe уже вставлен, смена `oid`, `videoid`, `hash`, `hd`, `autoplay`, `loop`, `jsapi`, `mute`, `unmute`, `t`, `videostartat`, `short` или `params` снимает его и возвращает фасад. Для `autoload`, `short` и `autopause` видимый элемент собирает iframe снова сам. `videotitle`, `videoplay`, `border` и `poster` играющий iframe не пересобирают: заголовок, подпись и рамка меняются на месте, `poster` меняет только картинку. Если `autopause` включают у уже вставленного iframe без `js_api` в адресе, iframe пересобирается.

Событие `liteVkVideoIframeLoaded` (`bubbles`, `cancelable`) уходит в момент вставки iframe, не по `load`. В `detail`: `oid`, `videoId`, `hash` уже после санитайзера.

Если задан `window.liteVkVideoNonce`, это значение ставится на `<style>` и на скрипт `videoplayer.js`. Без nonce стили — один общий `CSSStyleSheet` на страницу (`adoptedStyleSheets`). При первом наведении и при автозагрузке добавляется preconnect на `https://vk.ru`. На `https`-origin уже известного постера preconnect добавляется отдельно.

## Локальное демо

```sh
npm start
```

`npm start` — это `node vk-poster.mjs --demo`. Порт `8001`, если не задан `PORT`. Раздаются файлы пакета и `/vk-poster`.

Страница демо: http://localhost:8001/demo/index.html  
Корень http://localhost:8001/ открывает тот же файл. Адрес http://localhost:8001/demo/ — это каталог, `index.html` для него не подставляется, ответ `404 Not found`.

Плеер VK с parent `http://127.0.0.1` отвечает «Видео недоступно». С parent `http://localhost` тот же ролик в iframe показывается. Демо-сервер при `--demo` отвечает на `127.0.0.1` редиректом на `localhost`.

Тесты: `npm test` (`node --test`, jsdom).

## Лицензия

**MIT + [Commons Clause](https://commonsclause.com/)** — допускается свободное использование, копирование, изменение и встраивание (в том числе на коммерческих сайтах). Продажа самого программного обеспечения или продукта, ценность которого существенно определяется этой библиотекой, не разрешена.

Полный текст: [LICENSE](./LICENSE).
