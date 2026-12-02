import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

class TestIO {
    static records = [];
    static mode = 'silent';

    constructor(callback, options) {
        this.callback = callback;
        this.opts = options || {};
        TestIO.records.push(this);
    }

    observe(target) {
        this.target = target;
        if (TestIO.mode !== 'intersect') return;
        queueMicrotask(() => {
            this.callback([{
                isIntersecting: true,
                intersectionRatio: 1,
                target,
            }], this);
        });
    }

    unobserve() {}

    disconnect() {}
}

const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost:8001/demo/index.html',
});
const { window } = dom;

globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.customElements = window.customElements;
globalThis.CustomEvent = window.CustomEvent;
globalThis.AbortController = window.AbortController;
globalThis.DOMException = window.DOMException;
globalThis.IntersectionObserver = TestIO;
globalThis.sessionStorage = window.sessionStorage;
globalThis.CSSStyleSheet = undefined;
globalThis.fetch = async () => new Response('{"url":null}', {
    status: 404,
    headers: { 'content-type': 'application/json' },
});

const { LiteVKVideoEmbed } = await import('../lite-vkvideo.js');

function resetStatics() {
    LiteVKVideoEmbed.live.clear();
    LiteVKVideoEmbed.playbackOwner = null;
    LiteVKVideoEmbed.posterInflight.clear();
    TestIO.records.length = 0;
    TestIO.mode = 'silent';
}

function mount(attrs = {}) {
    const node = document.createElement('lite-vkvideo');
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    document.body.append(node);
    return node;
}

test('sanitizers reject hosts, scripts and broken ids', () => {
    assert.equal(LiteVKVideoEmbed.sanitizeOid('-22822305'), '-22822305');
    assert.equal(LiteVKVideoEmbed.sanitizeOid('1;drop'), '');
    assert.equal(LiteVKVideoEmbed.sanitizeVideoId('456242110'), '456242110');
    assert.equal(LiteVKVideoEmbed.sanitizeVideoId('-1'), '');
    assert.equal(LiteVKVideoEmbed.sanitizeHash('e037414127166efe'), 'e037414127166efe');
    assert.equal(LiteVKVideoEmbed.sanitizeHash('bad hash'), '');
    assert.equal(LiteVKVideoEmbed.sanitizeHash('a'.repeat(65)), '');
    assert.equal(LiteVKVideoEmbed.sanitizeTimeCode('1h2m3s'), '1h2m3s');
    assert.equal(LiteVKVideoEmbed.sanitizeTimeCode('5'), '');
    assert.equal(LiteVKVideoEmbed.timeCodeToSeconds('1h2m3s'), 3723);
    assert.equal(LiteVKVideoEmbed.sanitizeImageUrl('javascript:alert(1)'), '');
    assert.equal(
        LiteVKVideoEmbed.sanitizeImageUrl('https://evil.test/a.jpg', { trustedOnly: true }),
        ''
    );
    assert.equal(LiteVKVideoEmbed.sanitizeCssBorder('1px solid red'), '1px solid red');
    assert.equal(LiteVKVideoEmbed.sanitizeCssBorder('red; background:url(x)'), '');
});

test('false and 0 turn boolean attrs off; setters go through attributes', () => {
    resetStatics();
    const node = mount({
        oid: '-1',
        videoid: '2',
        loop: 'false',
        mute: '0',
        autoload: 'false',
        jsapi: 'false',
        short: 'false',
    });
    assert.equal(node.loop, false);
    assert.equal(node.mute, false);
    assert.equal(node.autoLoad, false);
    assert.equal(node.jsApi, false);
    assert.equal(node.short, false);
    const src = new URL(node.buildEmbedSrc(false));
    assert.equal(src.searchParams.has('loop'), false);
    assert.equal(src.searchParams.has('muted'), false);
    assert.equal(src.searchParams.has('js_api'), false);
    assert.equal(node.style.getPropertyValue('--aspect-ratio').includes('16 / 9'), true);
    node.loop = true;
    node.oid = '-99';
    assert.equal(node.getAttribute('oid'), '-99');
    assert.equal(node.oid, '-99');
    assert.equal(new URL(node.buildEmbedSrc(false)).searchParams.get('loop'), '1');
    node.remove();
});

test('click does not bubble and reports missing ids', () => {
    resetStatics();
    let parentClicks = 0;
    let reason = '';
    const wrap = document.createElement('div');
    wrap.addEventListener('click', () => {
        parentClicks += 1;
    });
    const node = document.createElement('lite-vkvideo');
    node.addEventListener('lite-vkvideo-error', (event) => {
        reason = event.detail.reason;
    });
    wrap.append(node);
    document.body.append(wrap);
    node.click();
    assert.equal(parentClicks, 0);
    assert.equal(reason, 'missing-ids');
    assert.equal(node.shadowRoot.querySelector('iframe'), null);
    assert.ok(node.shadowRoot.querySelector('svg path'));
    wrap.remove();
});

test('observer autoplay stays silent unless the embed is muted', () => {
    resetStatics();
    const node = mount({ oid: '-1', videoid: '2', autoload: '', autoplay: '' });
    assert.equal(new URL(node.buildEmbedSrc(true)).searchParams.get('autoplay'), '0');
    node.setAttribute('mute', '');
    assert.equal(new URL(node.buildEmbedSrc(true)).searchParams.get('autoplay'), '1');
    assert.equal(new URL(node.buildEmbedSrc(true)).searchParams.get('muted'), '1');
    node.remove();
});

test('a second short yields autoplay while the first one is playing', () => {
    resetStatics();
    const first = mount({ oid: '-1', videoid: '2', short: '' });
    first.addIframe(false);
    const second = mount({ oid: '-1', videoid: '3', short: '' });
    second.addIframe(true);
    const firstQuery = new URL(first.shadowRoot.querySelector('iframe').src).searchParams;
    const secondQuery = new URL(second.shadowRoot.querySelector('iframe').src).searchParams;
    assert.equal(firstQuery.get('autoplay'), '1');
    assert.equal(firstQuery.get('muted'), '1');
    assert.equal(secondQuery.get('autoplay'), '0');
    assert.equal(secondQuery.get('muted'), '1');
    first.remove();
    second.remove();
});

test('poster fetch waits until the element is near the viewport', async () => {
    resetStatics();
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        return new Response('{"url":null}', { status: 404 });
    };
    const node = mount({ oid: '-1', videoid: '2' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 0);
    assert.equal(node._posterNear, false);
    assert.ok(TestIO.records.some((obs) => obs.opts.rootMargin === '200px'));
    node.remove();
});

test('one in-flight poster request serves every waiter', async () => {
    resetStatics();
    let calls = 0;
    const first = LiteVKVideoEmbed.acquirePosterRequest('race', async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'https://vk.ru/a.jpg';
    });
    const second = LiteVKVideoEmbed.acquirePosterRequest('race', async () => {
        calls += 1;
        return 'https://vk.ru/b.jpg';
    });
    const [left, right] = await Promise.all([first.promise, second.promise]);
    first.release();
    second.release();
    assert.equal(calls, 1);
    assert.equal(left, 'https://vk.ru/a.jpg');
    assert.equal(right, 'https://vk.ru/a.jpg');
});

test('a removed element does not receive a player from a late script', async () => {
    resetStatics();
    const node = mount({ oid: '-1', videoid: '2', jsapi: '' });
    const generation = node._playerGeneration;
    const original = LiteVKVideoEmbed.loadVideoPlayerScript;
    LiteVKVideoEmbed.loadVideoPlayerScript = () => new Promise((resolve) => setTimeout(resolve, 40));
    window.VK = {
        VideoPlayer: () => ({
            destroy() {},
            pause() {},
            play() {},
            seek() {},
            mute() {},
            unmute() {},
            on() {},
        }),
    };
    try {
        node.click();
        node.remove();
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(node.vkPlayer, null);
        assert.ok(node._playerGeneration > generation);
    } finally {
        LiteVKVideoEmbed.loadVideoPlayerScript = original;
    }
});

test('videotitle keeps the iframe and videoid drops it', () => {
    resetStatics();
    const node = mount({ oid: '-1', videoid: '2' });
    node.click();
    const frame = node.shadowRoot.querySelector('iframe');
    node.setAttribute('videotitle', 'новое');
    assert.equal(node.shadowRoot.querySelector('iframe'), frame);
    node.setAttribute('params', 'from=test');
    assert.equal(node.shadowRoot.querySelector('iframe'), null);
    node.remove();
});

test('start time has one source and does not load the player by itself', () => {
    resetStatics();
    const node = mount({ oid: '-1', videoid: '2', t: '1h2m3s', videostartat: '5' });
    assert.equal(new URL(node.buildEmbedSrc(false)).searchParams.get('t'), '5s');
    node.removeAttribute('videostartat');
    node.setAttribute('t', '1h2m3s');
    assert.equal(new URL(node.buildEmbedSrc(false)).searchParams.get('t'), '1h2m3s');
    node.setAttribute('t', '5');
    const src = new URL(node.buildEmbedSrc(false));
    assert.equal(src.searchParams.get('t'), '5s');
    assert.equal(src.searchParams.has('js_api'), false);
    node.remove();
});

test('autopause pauses below 0.25 and resumes only that pause', () => {
    resetStatics();
    const node = mount({ oid: '-1', videoid: '2', autopause: '' });
    const calls = [];
    node.vkPlayer = {
        pause() { calls.push('pause'); },
        play() { calls.push('play'); },
    };
    const pauseObs = TestIO.records.find((obs) => Array.isArray(obs.opts.threshold));
    assert.ok(pauseObs);
    pauseObs.callback([{ isIntersecting: true, intersectionRatio: 0.1, target: node }], pauseObs);
    pauseObs.callback([{ isIntersecting: true, intersectionRatio: 0.5, target: node }], pauseObs);
    assert.deepEqual(calls, ['pause', 'play']);
    node.remove();
});

test('player script receives the page nonce', async () => {
    resetStatics();
    window.liteVkVideoNonce = 'nonce-1';
    delete window.VK;
    LiteVKVideoEmbed.videoPlayerScriptPromise = null;
    const scripts = [];
    const originalAppend = document.head.append.bind(document.head);
    document.head.append = (node) => {
        scripts.push(node);
        return originalAppend(node);
    };
    try {
        const pending = LiteVKVideoEmbed.loadVideoPlayerScript();
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(scripts[0].getAttribute('nonce'), 'nonce-1');
        assert.match(scripts[0].src, /videoplayer\.js$/);
        scripts[0].onerror();
        await pending.catch(() => {});
    } finally {
        document.head.append = originalAppend;
        delete window.liteVkVideoNonce;
        LiteVKVideoEmbed.videoPlayerScriptPromise = null;
    }
});

test('fetch timeout is 5s and preconnect is only vk.ru', () => {
    assert.equal(LiteVKVideoEmbed.POSTER_FETCH_TIMEOUT_MS, 5000);
    assert.match(String(LiteVKVideoEmbed.requestPoster), /priority: 'low'/);
    assert.match(String(LiteVKVideoEmbed.warmConnections), /vk\.ru/);
    assert.doesNotMatch(String(LiteVKVideoEmbed.warmConnections), /vk\.com/);
    assert.doesNotMatch(String(LiteVKVideoEmbed.warmConnections), /mycdn\.me/);
});
