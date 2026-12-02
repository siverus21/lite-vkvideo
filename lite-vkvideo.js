/**
 * lite-vkvideo — lightweight Shadow DOM facade for VK Video embeds.
 * Docs: https://dev.vk.com/ru/widgets/video
 *
 * Usage:
 *   <lite-vkvideo oid="…" videoid="…" hash="…" videotitle="…"></lite-vkvideo>
 *   <lite-vkvideo … poster="https://…"></lite-vkvideo>
 *
 * Without an explicit `poster`, the component tries same-origin `/vk-poster`
 * (see vk-poster.mjs). If the proxy is missing, shows a dark frame + play button.
 */
export class LiteVKVideoEmbed extends HTMLElement {
    static isPreconnected = false;
    static videoPlayerScriptPromise = null;
    static posterInflight = new Map();
    static POSTER_TIMEOUT_MS = 8000;
    static POSTER_FETCH_TIMEOUT_MS = 5000;
    static SCRIPT_TIMEOUT_MS = 8000;
    static AUTOPAUSE_RATIO = 0.25;
    static live = new Set();
    static playbackOwner = null;
    static warmedOrigins = new Set();
    static _sheet = null;

    /** Query keys owned by the component — `params` cannot override these. */
    static RESERVED_QUERY_KEYS = new Set(['oid', 'id', 'hash', 'hd', 't', 'autoplay', 'loop', 'muted', 'js_api']);

    /** Hosts allowed for poster URLs returned by the proxy. */
    static TRUSTED_POSTER_HOST_SUFFIXES = [
        'vk.ru',
        'vk.com',
        'vk.me',
        'vkuservideo.net',
        'userapi.com',
        'okcdn.ru',
        'mycdn.me',
        'vkvideo.ru',
    ];

    static STYLE = `
        :host {
          --aspect-ratio: var(--lite-vkvideo-aspect-ratio, 16 / 9);
          contain: content;
          display: block;
          position: relative;
          width: 100%;
          aspect-ratio: var(--aspect-ratio);
          background: #000;
          box-sizing: border-box;
        }

        :host([short]) {
          --aspect-ratio: var(--lite-vkvideo-aspect-ratio-short, 9 / 16);
        }

        :host([border]) {
          border: var(--lite-vkvideo-border, 1px solid rgba(0, 0, 0, 0.18));
          overflow: hidden;
        }

        #frame, #poster, iframe {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
        }

        #frame {
          cursor: pointer;
        }

        #poster {
          object-fit: cover;
          background: #000;
        }

        #title {
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          z-index: 2;
          padding: 12px 14px;
          color: #fff;
          font: 500 14px/1.35 system-ui, sans-serif;
          text-shadow: 0 1px 2px rgba(0, 0, 0, 0.65);
          pointer-events: none;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        #title:empty {
          display: none;
        }

        #frame.has-title::before {
          content: '';
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          height: 40px;
          background: linear-gradient(
            180deg,
            rgba(0, 0, 0, 0.7) 0%,
            rgba(0, 0, 0, 0.25) 65%,
            transparent 100%
          );
          z-index: 1;
          pointer-events: none;
        }

        #playButton {
          box-sizing: border-box;
          width: 80px;
          height: 80px;
          padding: 0;
          border: 0;
          border-radius: 50%;
          background: rgba(0, 0, 0, 0.55);
          color: #fff;
          z-index: 2;
          display: flex;
          align-items: center;
          justify-content: center;
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate3d(-50%, -50%, 0);
          cursor: inherit;
          transition: transform 0.18s ease, background-color 0.18s ease;
        }

        #playButton svg {
          display: block;
          width: 48px;
          height: 48px;
          pointer-events: none;
          opacity: 0.72;
          transition: opacity 0.18s ease;
        }

        #frame:hover #playButton,
        #playButton:hover,
        #playButton:focus-visible {
          transform: translate3d(-50%, -50%, 0) scale(1.12);
          background: rgba(0, 0, 0, 0.65);
        }

        #frame:hover #playButton svg,
        #playButton:hover svg,
        #playButton:focus-visible svg {
          opacity: 1;
        }

        #frame.activated {
          cursor: unset;
        }

        #frame.activated::before,
        #frame.activated > #playButton,
        #frame.activated > #title,
        #frame.activated > #poster {
          display: none;
        }
  `;

    constructor() {
        super();
        this.isIframeLoaded = false;
        this.vkPlayer = null;
        this._posterLoading = false;
        this._posterResolvedKey = '';
        this._posterGeneration = 0;
        this._posterEpoch = 0;
        this._posterDirty = false;
        this._posterAbort = null;
        this._posterTimer = null;
        this._playerGeneration = 0;
        this._observers = [];
        this._lifecycleAbort = null;
        this._ioReady = false;
        this._posterNear = false;
        this._posterNearObs = null;
        this._pausedByVisibility = false;
        this.setupDom();
    }

    static get observedAttributes() {
        return [
            'oid',
            'videoid',
            'hash',
            'videoplay',
            'videotitle',
            'hd',
            'autoplay',
            'loop',
            'jsapi',
            'mute',
            'unmute',
            't',
            'videostartat',
            'poster',
            'border',
            'short',
            'autoload',
            'autopause',
            'params',
        ];
    }

    /* ─── sanitizers / validators ─── */

    /** Strip control chars and limit length for display strings. */
    static sanitizeText(value, maxLen = 200) {
        return String(value ?? '')
            .replace(/[\u0000-\u001F\u007F]/g, '')
            .trim()
            .slice(0, maxLen);
    }

    /** VK owner id: optional minus + digits. */
    static sanitizeOid(raw) {
        const v = String(raw ?? '').trim();
        return /^-?\d{1,16}$/.test(v) ? v : '';
    }

    /** VK video id: digits only. */
    static sanitizeVideoId(raw) {
        const v = String(raw ?? '').trim();
        return /^\d{1,16}$/.test(v) ? v : '';
    }

    /** Embed hash: hex / alnum. */
    static sanitizeHash(raw) {
        const v = String(raw ?? '').trim();
        return /^[a-zA-Z0-9]{1,64}$/.test(v) ? v : '';
    }

    static timeCodeToSeconds(code) {
        const h = /(\d+)h/.exec(code);
        const m = /(\d+)m/.exec(code);
        const s = /(\d+)s/.exec(code);
        const total =
            (h ? parseInt(h[1], 10) : 0) * 3600 +
            (m ? parseInt(m[1], 10) : 0) * 60 +
            (s ? parseInt(s[1], 10) : 0);
        return Number.isFinite(total) && total > 0 ? total : 0;
    }

    /** `t` as 00h00m00s (or subset). */
    static sanitizeTimeCode(raw) {
        const v = String(raw ?? '')
            .trim()
            .toLowerCase();
        if (!/^(?:\d{1,3}h)?(?:\d{1,3}m)?(?:\d{1,3}s)?$/.test(v) || !/[hms]/.test(v)) {
            return '';
        }
        return v;
    }

    /** CSS border shorthand — reject injection vectors. */
    static sanitizeCssBorder(raw) {
        const v = String(raw ?? '')
            .trim()
            .slice(0, 80);
        if (!v) return '';
        if (/[;{}\\]|url\s*\(|expression|@import|javascript:/i.test(v)) {
            return '';
        }
        if (!/^[\w\s#%.,()/*+-]+$/i.test(v)) return '';
        return v;
    }

    /** Validate image URL — only http(s). Optionally restrict to VK CDN hosts. */
    static sanitizeImageUrl(raw, opts = {}) {
        const value = String(raw ?? '').trim();
        if (!value || value.length > 2048) return '';
        let url;
        try {
            url = new URL(value, window.location.href);
        } catch {
            return '';
        }
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
        if (opts.trustedOnly) {
            const host = url.hostname.toLowerCase();
            const ok = LiteVKVideoEmbed.TRUSTED_POSTER_HOST_SUFFIXES.some(
                (suffix) => host === suffix || host.endsWith(`.${suffix}`)
            );
            if (!ok) return '';
        }
        return url.href;
    }

    static safeJsonParse(text) {
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    }

    /* ─── lifecycle ─── */

    connectedCallback() {
        this._lifecycleAbort?.abort();
        this._lifecycleAbort = new AbortController();
        const { signal } = this._lifecycleAbort;

        this.addEventListener('pointerover', () => LiteVKVideoEmbed.warmConnections(), { once: true, signal });
        this.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!this.hasValidIds) {
                this.dispatchEvent(new CustomEvent('lite-vkvideo-error', {
                    detail: { reason: 'missing-ids' },
                    bubbles: true,
                    composed: true,
                }));
                return;
            }
            this.addIframe();
        }, { signal });

        LiteVKVideoEmbed.live.add(this);
        this.setupComponent();
        this.initPosterObserver();
    }

    disconnectedCallback() {
        this._lifecycleAbort?.abort();
        this._lifecycleAbort = null;
        this._posterEpoch++;
        this._posterAbort?.abort();
        this._posterAbort = null;
        this.clearPosterTimer();
        this._posterNearObs?.disconnect();
        this._posterNearObs = null;
        this._posterNear = false;
        this.disconnectObservers();
        LiteVKVideoEmbed.live.delete(this);
        if (LiteVKVideoEmbed.playbackOwner === this) LiteVKVideoEmbed.playbackOwner = null;
        this._playerGeneration++;
        this.safePlayerCall('pause');
        this.destroyPlayer();
        const iframe = this.shadowRoot?.querySelector('iframe');
        if (iframe) iframe.src = 'about:blank';
        this._ioReady = false;
    }

    /* ─── attribute accessors ─── */

    get oid() {
        return LiteVKVideoEmbed.sanitizeOid(this.getAttribute('oid'));
    }

    set oid(value) {
        this.setAttribute('oid', value == null ? '' : String(value));
    }

    get videoId() {
        return LiteVKVideoEmbed.sanitizeVideoId(this.getAttribute('videoid'));
    }

    set videoId(value) {
        this.setAttribute('videoid', value == null ? '' : String(value));
    }

    get hash() {
        return LiteVKVideoEmbed.sanitizeHash(this.getAttribute('hash'));
    }

    set hash(value) {
        this.setAttribute('hash', value == null ? '' : String(value));
    }

    get videoTitle() {
        return LiteVKVideoEmbed.sanitizeText(this.getAttribute('videotitle') || 'Video');
    }

    set videoTitle(value) {
        this.setAttribute('videotitle', value == null ? '' : String(value));
    }

    get videoPlay() {
        return LiteVKVideoEmbed.sanitizeText(this.getAttribute('videoplay') || 'Play', 80);
    }

    set videoPlay(value) {
        this.setAttribute('videoplay', value == null ? '' : String(value));
    }

    get poster() {
        return LiteVKVideoEmbed.sanitizeImageUrl(this.getAttribute('poster') || '');
    }

    set poster(value) {
        this.setAttribute('poster', value == null ? '' : String(value));
    }

    /** Seek seconds. `videostartat`, else timecode `t`, else numeric `t`. */
    get videoStartAtSeconds() {
        return this.resolveStartTime().seconds;
    }

    /** `t` query. A sanitized timecode is kept; numbers use the short form. */
    get startTimeParam() {
        return this.resolveStartTime().param;
    }

    resolveStartTime() {
        const cap = 86400 * 24;
        if (this.hasAttribute('videostartat')) {
            const n = parseInt(this.getAttribute('videostartat') || '', 10);
            const seconds = Number.isFinite(n) && n > 0 ? Math.min(n, cap) : 0;
            return { seconds, param: seconds > 0 ? this.formatStartTime(seconds) : '' };
        }
        const coded = LiteVKVideoEmbed.sanitizeTimeCode(this.getAttribute('t'));
        if (coded) {
            const raw = LiteVKVideoEmbed.timeCodeToSeconds(coded);
            const seconds = Math.min(raw, cap);
            if (!(seconds > 0)) return { seconds: 0, param: '' };
            return { seconds, param: raw === seconds ? coded : this.formatStartTime(seconds) };
        }
        const t = (this.getAttribute('t') || '').trim();
        if (/^\d{1,7}$/.test(t)) {
            const n = parseInt(t, 10);
            const seconds = Number.isFinite(n) && n > 0 ? Math.min(n, cap) : 0;
            return { seconds, param: seconds > 0 ? this.formatStartTime(seconds) : '' };
        }
        return { seconds: 0, param: '' };
    }

    /**
     * Explicit autoplay attr: true / false / null (use facade defaults).
     * Presence or "1"/"true" → on; "0"/"false" → off.
     */
    get autoplayPref() {
        if (!this.hasAttribute('autoplay')) return null;
        const v = (this.getAttribute('autoplay') || '').trim().toLowerCase();
        if (v === '0' || v === 'false') return false;
        return true;
    }

    get hd() {
        const v = this.getAttribute('hd');
        return v && ['1', '2', '3', '4'].includes(v) ? v : '';
    }

    set hd(value) {
        this.setAttribute('hd', value == null ? '' : String(value));
    }

    /** Present, and not the string "0" or "false". */
    hasFlag(name) {
        if (!this.hasAttribute(name)) return false;
        const v = (this.getAttribute(name) || '').trim().toLowerCase();
        return v !== '0' && v !== 'false';
    }

    setFlag(name, value) {
        if (value === false || value == null) {
            this.removeAttribute(name);
            return;
        }
        this.setAttribute(name, value === true ? '' : String(value));
    }

    get loop() {
        return this.hasFlag('loop');
    }

    set loop(value) {
        this.setFlag('loop', value);
    }

    get mute() {
        return this.hasFlag('mute');
    }

    set mute(value) {
        this.setFlag('mute', value);
    }

    get unmute() {
        return this.hasFlag('unmute');
    }

    set unmute(value) {
        this.setFlag('unmute', value);
    }

    get jsApi() {
        return this.hasFlag('jsapi');
    }

    set jsApi(value) {
        this.setFlag('jsapi', value);
    }

    get autoLoad() {
        return this.hasFlag('autoload');
    }

    set autoLoad(value) {
        this.setFlag('autoload', value);
    }

    get autoPause() {
        return this.hasFlag('autopause');
    }

    set autoPause(value) {
        this.setFlag('autopause', value);
    }

    get short() {
        return this.hasFlag('short');
    }

    set short(value) {
        this.setFlag('short', value);
    }

    get params() {
        return this.getAttribute('params') || '';
    }

    set params(value) {
        this.setAttribute('params', value == null ? '' : String(value));
    }

    get cacheKey() {
        if (this.poster) return `lite-vkvideo-poster:attr:${this.poster}`;
        return `lite-vkvideo-poster:${this.oid}_${this.videoId}_${this.hash}`;
    }

    get hasValidIds() {
        return Boolean(this.oid && this.videoId);
    }

    /* ─── DOM ─── */

    setupDom() {
        if (this.shadowRoot) return;

        const root = this.attachShadow({ mode: 'open' });
        const sheet = LiteVKVideoEmbed.sharedStyleSheet();
        let styled = false;
        if (!window.liteVkVideoNonce && sheet && 'adoptedStyleSheets' in root) {
            try {
                root.adoptedStyleSheets = [sheet];
                styled = true;
            } catch {
                styled = false;
            }
        }
        if (!styled) {
            const style = document.createElement('style');
            if (window.liteVkVideoNonce) {
                style.setAttribute('nonce', String(window.liteVkVideoNonce));
            }
            style.textContent = LiteVKVideoEmbed.STYLE;
            root.append(style);
        }

        const frame = document.createElement('div');
        frame.id = 'frame';

        const poster = document.createElement('img');
        poster.id = 'poster';
        poster.alt = '';
        poster.decoding = 'async';
        poster.loading = 'lazy';
        poster.hidden = true;
        poster.referrerPolicy = 'no-referrer';

        const title = document.createElement('div');
        title.id = 'title';

        const playButton = document.createElement('button');
        playButton.id = 'playButton';
        playButton.setAttribute('part', 'playButton');
        playButton.type = 'button';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('fill-rule', 'evenodd');
        svg.setAttribute('clip-rule', 'evenodd');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('width', '48');
        svg.setAttribute('height', '48');
        svg.setAttribute('viewBox', '0 0 48 48');
        svg.setAttribute('fill', 'var(--btn-color, #fff)');
        const iconPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        iconPath.setAttribute(
            'd',
            'm14.4 8.76 24.02 13.85a1.6 1.6 0 0 1 0 2.78L14.4 39.24a1.6 1.6 0 0 1-2.4-1.39v-27.7a1.6 1.6 0 0 1 2.4-1.39'
        );
        svg.append(iconPath);
        playButton.append(svg);

        frame.append(poster, title, playButton);
        root.append(frame);

        this.domRefFrame = frame;
        this.domRefPoster = poster;
        this.domRefPlayButton = playButton;
        this.domRefTitle = title;
    }

    setupComponent() {
        if (!this.domRefFrame) return;

        try {
            const label = `${this.videoPlay}: ${this.videoTitle}`;
            this.domRefPlayButton.setAttribute('aria-label', label);
            this.setAttribute('title', label);
            this.domRefPoster.alt = label;
            this.domRefTitle.textContent = this.hasAttribute('videotitle') ? this.videoTitle : '';
            this.domRefFrame.classList.toggle('has-title', this.hasAttribute('videotitle'));
            this.applyBorder();
            if (this.hasAttribute('short') && !this.short) {
                this.style.setProperty('--aspect-ratio', 'var(--lite-vkvideo-aspect-ratio, 16 / 9)');
            } else {
                this.style.removeProperty('--aspect-ratio');
            }

            if (this.autoLoad || this.autoPause || this.short) {
                this.initIntersectionObserver();
            }
        } catch {
            /* never break the host page */
        }
    }

    applyBorder() {
        if (!this.hasAttribute('border')) {
            this.style.removeProperty('--lite-vkvideo-border');
            return;
        }
        const value = (this.getAttribute('border') || '').trim();
        if (!value || value === 'true' || value === '1') {
            this.style.removeProperty('--lite-vkvideo-border');
            return;
        }
        const safe = LiteVKVideoEmbed.sanitizeCssBorder(value);
        if (safe) {
            this.style.setProperty('--lite-vkvideo-border', safe);
        } else {
            this.style.removeProperty('--lite-vkvideo-border');
        }
    }

    attributeChangedCallback(name, oldVal, newVal) {
        if (oldVal === newVal || !this.domRefFrame) return;

        try {
            this.setupComponent();

            if (['oid', 'videoid', 'hash', 'poster'].includes(name)) {
                this.invalidatePoster();
            }

            const resetIframeAttrs = [
                'oid',
                'videoid',
                'hash',
                'hd',
                'autoplay',
                'loop',
                'jsapi',
                'mute',
                'unmute',
                't',
                'videostartat',
                'short',
                'params',
            ];
            const willReset = this.domRefFrame.classList.contains('activated') && resetIframeAttrs.includes(name);
            const rebind =
                ['short', 'autoload', 'autopause'].includes(name) ||
                (['oid', 'videoid', 'hash'].includes(name) && !this.isIframeLoaded);
            if (rebind && !willReset) {
                this.disconnectObservers();
                this._ioReady = false;
                if (this.isConnected) this.initIntersectionObserver();
            }

            if (willReset) {
                this.resetIframe();
            } else if (name === 'autopause' && this.autoPause && this.isIframeLoaded) {
                const src = this.shadowRoot?.querySelector('iframe')?.src || '';
                if (!src.includes('js_api=')) this.resetIframe();
            }
        } catch {
            /* no-op */
        }
    }

    resetIframe() {
        this._playerGeneration++;
        this.safePlayerCall('pause');
        this.destroyPlayer();
        const iframe = this.shadowRoot?.querySelector('iframe');
        if (iframe) {
            iframe.src = 'about:blank';
            iframe.remove();
        }
        this.domRefFrame?.classList.remove('activated');
        this.isIframeLoaded = false;
        this._pausedByVisibility = false;
        if (LiteVKVideoEmbed.playbackOwner === this) LiteVKVideoEmbed.playbackOwner = null;
        this.disconnectObservers();
        this._ioReady = false;
        if (this.isConnected) this.initIntersectionObserver();
    }

    /* ─── poster ─── */

    /**
     * Show poster only after the image loads. Cache the URL at that moment.
     * `epoch` drops a result that lost the race with a newer id/hash/poster.
     */
    setPosterUrl(url, { trustedOnly = false, signal = null, epoch = 0, cacheKey = '' } = {}) {
        const safe = LiteVKVideoEmbed.sanitizeImageUrl(url, { trustedOnly });
        const img = this.domRefPoster;
        if (!safe || !img) return Promise.resolve(false);
        if (signal?.aborted || epoch !== this._posterEpoch) return Promise.resolve(false);

        const storageKey = cacheKey || this.cacheKey;
        return new Promise((resolve) => {
            let settled = false;
            const finish = (ok) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                img.onload = null;
                img.onerror = null;
                signal?.removeEventListener('abort', onAbort);
                if (epoch !== this._posterEpoch || !this.isConnected) {
                    resolve(false);
                    return;
                }
                if (!ok) {
                    img.removeAttribute('src');
                    img.hidden = true;
                    try {
                        sessionStorage.removeItem(storageKey);
                    } catch {
                        /* private mode */
                    }
                    resolve(false);
                    return;
                }
                img.hidden = false;
                try {
                    sessionStorage.setItem(storageKey, safe);
                } catch {
                    /* private mode / quota */
                }
                resolve(true);
            };
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), LiteVKVideoEmbed.POSTER_TIMEOUT_MS);
            signal?.addEventListener('abort', onAbort, { once: true });
            img.onload = () => finish(true);
            img.onerror = () => finish(false);
            img.loading = 'eager';
            img.hidden = true;
            if (safe.startsWith('https:')) LiteVKVideoEmbed.addPrefetch(safe);
            img.src = safe;
            if (img.complete && img.naturalWidth > 0) finish(true);
        });
    }

    clearPosterImage() {
        const img = this.domRefPoster;
        if (!img) return;
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        img.hidden = true;
    }

    clearPosterTimer() {
        if (this._posterTimer != null) {
            clearTimeout(this._posterTimer);
            this._posterTimer = null;
        }
    }

    scheduleResolvePoster() {
        this.clearPosterTimer();
        this._posterTimer = setTimeout(() => {
            this._posterTimer = null;
            void this.resolvePoster();
        }, 0);
    }

    /** Drop the in-flight poster attempt and load again for the current ids. */
    invalidatePoster() {
        this._posterEpoch++;
        this._posterResolvedKey = '';
        this._posterAbort?.abort();
        this.clearPosterImage();
        if (this._posterLoading) {
            this._posterDirty = true;
            return;
        }
        this._posterDirty = false;
        if (this._posterNear) this.scheduleResolvePoster();
    }

    initPosterObserver() {
        this._posterNearObs?.disconnect();
        this._posterNearObs = null;
        if (typeof IntersectionObserver !== 'function') {
            this._posterNear = true;
            this.scheduleResolvePoster();
            return;
        }
        try {
            const obs = new IntersectionObserver((entries) => {
                const near = entries.some((entry) => entry.isIntersecting);
                this._posterNear = near;
                if (near) this.scheduleResolvePoster();
            }, { rootMargin: '200px' });
            obs.observe(this);
            this._posterNearObs = obs;
        } catch {
            this._posterNear = true;
            this.scheduleResolvePoster();
        }
    }

    async resolvePoster() {
        if (!this.isConnected || !this._posterNear) return;
        if (this._posterLoading) {
            this._posterDirty = true;
            return;
        }

        const key = this.cacheKey;
        if (this._posterResolvedKey === key && this.domRefPoster?.getAttribute('src')) return;

        const generation = ++this._posterGeneration;
        const epoch = this._posterEpoch;
        this._posterLoading = true;
        this._posterAbort?.abort();
        this._posterAbort = new AbortController();
        const signal = this._posterAbort.signal;
        const stillCurrent = () =>
            this.isConnected &&
            generation === this._posterGeneration &&
            epoch === this._posterEpoch &&
            this.cacheKey === key;

        let ticket = null;
        try {
            if (this.poster) {
                const ok = await this.setPosterUrl(this.poster, { signal, epoch, cacheKey: key });
                if (stillCurrent() && ok) this._posterResolvedKey = key;
                return;
            }

            let cached = '';
            try {
                cached = sessionStorage.getItem(key) || '';
            } catch {
                cached = '';
            }
            if (cached && stillCurrent()) {
                const ok = await this.setPosterUrl(cached, {
                    trustedOnly: true,
                    signal,
                    epoch,
                    cacheKey: key,
                });
                if (!stillCurrent()) return;
                if (ok) {
                    this._posterResolvedKey = key;
                    return;
                }
            }

            if (!this.hasValidIds || !stillCurrent()) return;

            ticket = LiteVKVideoEmbed.acquirePosterRequest(key, (sharedSignal) =>
                LiteVKVideoEmbed.requestPoster(this.oid, this.videoId, this.hash, sharedSignal)
            );
            const url = await LiteVKVideoEmbed.waitWithSignal(ticket.promise, signal);
            if (!stillCurrent() || !url) return;
            const ok = await this.setPosterUrl(url, {
                trustedOnly: true,
                signal,
                epoch,
                cacheKey: key,
            });
            if (stillCurrent() && ok) this._posterResolvedKey = key;
        } catch (err) {
            if (err?.name !== 'AbortError') {
                /* network / parse */
            }
        } finally {
            ticket?.release();
            if (generation === this._posterGeneration) {
                this._posterLoading = false;
                const stale = this._posterDirty || epoch !== this._posterEpoch;
                this._posterDirty = false;
                if (stale && this.isConnected && this._posterNear) this.scheduleResolvePoster();
            }
        }
    }

    static acquirePosterRequest(key, factory) {
        let entry = LiteVKVideoEmbed.posterInflight.get(key);
        if (!entry) {
            const abort = new AbortController();
            const promise = Promise.resolve().then(() => factory(abort.signal));
            entry = { promise, abort, waiters: 0 };
            LiteVKVideoEmbed.posterInflight.set(key, entry);
        }
        entry.waiters += 1;
        let released = false;
        return {
            promise: entry.promise,
            release() {
                if (released) return;
                released = true;
                entry.waiters -= 1;
                if (entry.waiters > 0) return;
                try {
                    entry.abort.abort();
                } catch {
                    /* no-op */
                }
                if (LiteVKVideoEmbed.posterInflight.get(key) === entry) {
                    LiteVKVideoEmbed.posterInflight.delete(key);
                }
            },
        };
    }

    static waitWithSignal(promise, signal) {
        if (!signal) return promise;
        if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', onAbort, { once: true });
            promise.then(
                (value) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(value);
                },
                (error) => {
                    signal.removeEventListener('abort', onAbort);
                    reject(error);
                }
            );
        });
    }

    static async requestPoster(oid, id, hash, signal) {
        if (signal?.aborted) return '';
        const qs = new URLSearchParams({ oid, id });
        if (hash) qs.set('hash', hash);
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), LiteVKVideoEmbed.POSTER_FETCH_TIMEOUT_MS);
        const onParentAbort = () => timeout.abort();
        signal?.addEventListener('abort', onParentAbort, { once: true });
        try {
            const res = await fetch(`/vk-poster?${qs}`, {
                credentials: 'same-origin',
                signal: timeout.signal,
                priority: 'low',
            });
            if (!res.ok) return '';
            const text = await res.text();
            if (text.length > 100000) return '';
            const data = LiteVKVideoEmbed.safeJsonParse(text);
            return LiteVKVideoEmbed.sanitizeImageUrl(data?.url || '', { trustedOnly: true });
        } catch {
            return '';
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onParentAbort);
        }
    }

    /* ─── embed ─── */

    formatStartTime(seconds) {
        const total = Math.max(0, Math.min(Math.floor(Number(seconds) || 0), 86400 * 24));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        let out = '';
        if (h) out += `${h}h`;
        if (m) out += `${m}m`;
        if (s || !out) out += `${s}s`;
        return out;
    }

    /** Merge user `params` without overriding reserved keys. */
    applySafeParams(query) {
        const raw = this.params;
        if (!raw || raw.length > 1024) return;

        try {
            new URLSearchParams(raw).forEach((value, key) => {
                const k = String(key).trim().toLowerCase();
                if (!/^[a-z][a-z0-9_]{0,63}$/.test(k)) return;
                if (LiteVKVideoEmbed.RESERVED_QUERY_KEYS.has(k)) return;
                const v = String(value).slice(0, 256);
                if (/[\r\n]/.test(v)) return;
                query.set(k, v);
            });
        } catch {
            /* ignore malformed params */
        }
    }

    buildEmbedSrc(fromObserver = false, yieldPlayback = false) {
        if (!this.hasValidIds) return '';

        const query = new URLSearchParams();
        query.set('oid', this.oid);
        query.set('id', this.videoId);
        if (this.hash) query.set('hash', this.hash);

        if (this.hd) query.set('hd', this.hd);

        const t = this.startTimeParam;
        if (t) query.set('t', t);

        let mutedParam = '';
        if (this.mute) mutedParam = '1';
        else if (this.unmute) mutedParam = '0';
        else if (this.short) mutedParam = '1';
        if (mutedParam) query.set('muted', mutedParam);

        let autoplay;
        if (yieldPlayback || this.autoplayPref === false) autoplay = 0;
        else if (fromObserver && mutedParam !== '1') autoplay = 0;
        else if (this.autoplayPref === true || this.short) autoplay = 1;
        else autoplay = fromObserver ? 0 : 1;
        query.set('autoplay', String(autoplay));

        if (this.loop || this.short) {
            query.set('loop', '1');
        }

        if (this.jsApi || this.autoPause) query.set('js_api', '1');

        this.applySafeParams(query);

        return `https://vk.ru/video_ext.php?${query.toString()}`;
    }

    createIframe(fromObserver = false, yieldPlayback = false) {
        const src = this.buildEmbedSrc(fromObserver, yieldPlayback);
        if (!src) return null;

        const iframe = document.createElement('iframe');
        iframe.setAttribute('credentialless', '');
        iframe.setAttribute('frameborder', '0');
        iframe.setAttribute('allowfullscreen', '');
        iframe.title = this.videoTitle;
        iframe.referrerPolicy = 'strict-origin-when-cross-origin';
        iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
        iframe.loading = 'eager';
        // Assign src last so attributes apply first
        iframe.src = src;
        return iframe;
    }

    addIframe(fromObserver = false) {
        if (this.isIframeLoaded || !this.isConnected || !this.domRefFrame) return;
        if (!this.hasValidIds) return;

        const owner = LiteVKVideoEmbed.playbackOwner;
        const yieldPlayback = Boolean(
            fromObserver && owner && owner !== this && owner.isConnected
        );

        try {
            const iframe = this.createIframe(fromObserver, yieldPlayback);
            if (!iframe) return;

            this.domRefFrame.append(iframe);
            this.domRefFrame.classList.add('activated');
            this.isIframeLoaded = true;

            let autoplay = '0';
            try {
                autoplay = new URL(iframe.src).searchParams.get('autoplay') || '0';
            } catch {
                autoplay = '0';
            }
            if (autoplay === '1') {
                LiteVKVideoEmbed.playbackOwner = this;
                for (const other of LiteVKVideoEmbed.live) {
                    if (other !== this) other.safePlayerCall('pause');
                }
            }

            const startAt = this.videoStartAtSeconds;
            if (this.autoPause || this.jsApi) {
                const generation = this._playerGeneration;
                void this.initVkPlayer().then(() => {
                    if (!this.isConnected || !this.isIframeLoaded || generation !== this._playerGeneration) return;
                    if (this._pausedByVisibility) this.safePlayerCall('pause');
                    else if (startAt > 0) this.applyStartTime(startAt);
                    if (this.mute) this.applyMute();
                    else if (this.unmute) this.applyUnmute();
                });
            }

            this.dispatchEvent(
                new CustomEvent('liteVkVideoIframeLoaded', {
                    detail: {
                        oid: this.oid,
                        videoId: this.videoId,
                        hash: this.hash,
                    },
                    bubbles: true,
                    cancelable: true,
                })
            );
        } catch {
            this.isIframeLoaded = false;
            this.domRefFrame?.classList.remove('activated');
        }
    }

    /* ─── observers / player ─── */

    disconnectObservers() {
        for (const obs of this._observers) {
            try {
                obs.disconnect();
            } catch {
                /* no-op */
            }
        }
        this._observers = [];
    }

    initIntersectionObserver() {
        if (!this.autoLoad && !this.autoPause && !this.short) return;
        if (this._ioReady || typeof IntersectionObserver !== 'function') return;
        this._ioReady = true;

        try {
            const loadObs = new IntersectionObserver((entries, obs) => {
                for (const entry of entries) {
                    if (entry.isIntersecting && !this.isIframeLoaded) {
                        LiteVKVideoEmbed.warmConnections();
                        this.addIframe(true);
                        if (this.isIframeLoaded) obs.unobserve(this);
                    }
                }
            });
            loadObs.observe(this);
            this._observers.push(loadObs);

            if (this.autoPause) {
                const pauseObs = new IntersectionObserver(
                    (entries) => {
                        for (const entry of entries) {
                            const ratio = entry.intersectionRatio || 0;
                            const visible = entry.isIntersecting && ratio >= LiteVKVideoEmbed.AUTOPAUSE_RATIO;
                            if (!visible) {
                                this._pausedByVisibility = true;
                                this.safePlayerCall('pause');
                                continue;
                            }
                            if (!this._pausedByVisibility) continue;
                            this._pausedByVisibility = false;
                            const owner = LiteVKVideoEmbed.playbackOwner;
                            if (owner && owner !== this && owner.isConnected) continue;
                            this.safePlayerCall('play');
                        }
                    },
                    { threshold: [0, LiteVKVideoEmbed.AUTOPAUSE_RATIO, 1] }
                );
                pauseObs.observe(this);
                this._observers.push(pauseObs);
            }
        } catch {
            this._ioReady = false;
        }
    }

    destroyPlayer() {
        try {
            this.vkPlayer?.destroy?.();
        } catch {
            /* no-op */
        }
        this.vkPlayer = null;
    }

    safePlayerCall(method, ...args) {
        const player = this.vkPlayer;
        if (!player || typeof player[method] !== 'function') return;
        try {
            player[method](...args);
        } catch {
            /* no-op */
        }
    }

    async initVkPlayer() {
        const iframe = this.shadowRoot?.querySelector('iframe');
        if (!iframe || !this.isConnected) return;
        const generation = this._playerGeneration;

        try {
            await LiteVKVideoEmbed.loadVideoPlayerScript();
            if (
                generation !== this._playerGeneration ||
                !this.isConnected ||
                iframe.isConnected === false ||
                !window.VK?.VideoPlayer
            ) {
                return;
            }
            this.vkPlayer = window.VK.VideoPlayer(iframe);
        } catch {
            if (generation === this._playerGeneration) this.vkPlayer = null;
        }
    }

    applyStartTime(startAt) {
        const player = this.vkPlayer;
        if (!player || typeof player.seek !== 'function' || !(startAt > 0)) return;

        let done = false;
        const seekOnce = () => {
            if (done) return;
            try {
                const current = Number(player.getCurrentTime?.());
                if (Number.isFinite(current) && Math.abs(current - startAt) <= 1.25) {
                    done = true;
                    return;
                }
                const duration = Number(player.getDuration?.()) || 0;
                let target = startAt;
                if (duration > 0 && startAt >= duration) {
                    target = Math.max(0, duration - 1);
                }
                player.seek(target);
                done = true;
            } catch {
                /* no-op */
            }
        };

        for (const eventName of ['inited', 'started', 'timeupdate']) {
            try {
                player.on?.(eventName, seekOnce);
            } catch {
                /* no-op */
            }
        }
    }

    applyMute() {
        if (typeof this.vkPlayer?.mute !== 'function') return;
        const mute = () => this.safePlayerCall('mute');
        mute();
        try {
            this.vkPlayer.on?.('inited', mute);
        } catch {
            /* no-op */
        }
    }

    applyUnmute() {
        if (typeof this.vkPlayer?.unmute !== 'function') return;
        const unmute = () => this.safePlayerCall('unmute');
        unmute();
        try {
            this.vkPlayer.on?.('inited', unmute);
        } catch {
            /* no-op */
        }
    }

    static loadVideoPlayerScript() {
        if (window.VK?.VideoPlayer) return Promise.resolve();
        if (LiteVKVideoEmbed.videoPlayerScriptPromise) {
            return LiteVKVideoEmbed.videoPlayerScriptPromise;
        }

        LiteVKVideoEmbed.videoPlayerScriptPromise = new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) {
                    LiteVKVideoEmbed.videoPlayerScriptPromise = null;
                    reject(error);
                    return;
                }
                resolve();
            };
            const timer = setTimeout(() => {
                finish(new Error('VK VideoPlayer script timed out'));
            }, LiteVKVideoEmbed.SCRIPT_TIMEOUT_MS);
            try {
                const script = document.createElement('script');
                script.src = 'https://vk.ru/js/api/videoplayer.js';
                script.async = true;
                script.referrerPolicy = 'no-referrer';
                if (window.liteVkVideoNonce) {
                    script.setAttribute('nonce', String(window.liteVkVideoNonce));
                }
                script.onload = () => finish();
                script.onerror = () => finish(new Error('Failed to load VK VideoPlayer script'));
                document.head.append(script);
            } catch (err) {
                finish(err);
            }
        });
        return LiteVKVideoEmbed.videoPlayerScriptPromise;
    }

    static sharedStyleSheet() {
        if (LiteVKVideoEmbed._sheet) return LiteVKVideoEmbed._sheet;
        if (typeof CSSStyleSheet !== 'function') return null;
        try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(LiteVKVideoEmbed.STYLE);
            LiteVKVideoEmbed._sheet = sheet;
            return sheet;
        } catch {
            return null;
        }
    }

    static addPrefetch(url) {
        try {
            const parsed = new URL(url, window.location.href);
            if (parsed.protocol !== 'https:') return;
            if (LiteVKVideoEmbed.warmedOrigins.has(parsed.origin)) return;
            LiteVKVideoEmbed.warmedOrigins.add(parsed.origin);
            const link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = parsed.origin;
            link.crossOrigin = 'anonymous';
            document.head.append(link);
        } catch {
            /* no-op */
        }
    }

    static warmConnections() {
        if (LiteVKVideoEmbed.isPreconnected || window.liteVkVideoIsPreconnected) {
            return;
        }
        LiteVKVideoEmbed.addPrefetch('https://vk.ru');
        LiteVKVideoEmbed.isPreconnected = true;
        window.liteVkVideoIsPreconnected = true;
    }
}

if (!customElements.get('lite-vkvideo')) {
    customElements.define('lite-vkvideo', LiteVKVideoEmbed);
}
