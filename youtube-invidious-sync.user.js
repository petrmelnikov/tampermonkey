// ==UserScript==
// @name         YouTube — Invidious Sync & Player Only
// @namespace    https://github.com/petrmelnikov/tampermonkey
// @version      1.0.0
// @description  Синхронизация просмотра с invidious-fe и режим «Только плеер» для Safari на iPad.
// @match        https://www.youtube.com/*
// @match        https://youtube.com/*
// @match        https://m.youtube.com/*
// @noframes
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const SETTINGS = 'invidious-fe.settings';
  let settings = GM_getValue(SETTINGS, null);
  let session = null;
  let navigating = false;
  let navigationTimer;
  let status = '';
  const mediaSources = new WeakMap();

  function watchId() {
    const id = new URLSearchParams(location.search).get('v');
    return location.pathname === '/watch' && /^[\w-]{11}$/.test(id || '') ? id : null;
  }

  function findVideo() {
    return document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('#movie_player video, #player-container-id video, ytm-player video, ytd-player video');
  }

  function playerFor(video) {
    // Mobile playback controls can be siblings of #movie_player.
    return video?.closest('#player-container-id') ||
      video?.closest('#movie_player, .html5-video-player, ytd-player, ytm-player');
  }

  function videoData(player) {
    try { return player?.getVideoData?.() || {}; } catch { return {}; }
  }

  // A watch URL can change before YouTube replaces the previous media source.
  function isContent(video, id) {
    if (navigating || !video?.isConnected || watchId() !== id || video.readyState < 1 ||
        !Number.isFinite(video.duration) || video.duration <= 0) return false;
    const player = video.closest('#movie_player, .html5-video-player');
    if (player?.matches('.ad-showing, .ad-interrupting, .ytp-live')) return false;
    const data = videoData(player);
    const actual = data.video_id || video.closest('ytd-watch-flexy')?.getAttribute('video-id');
    if (data.isLive || (actual && actual !== id)) return false;
    const source = video.currentSrc;
    if (source) {
      const previous = mediaSources.get(video);
      if (previous?.source === source && previous.id !== id) return false;
      if (previous?.source !== source) mediaSources.set(video, { source, id });
    }
    return true;
  }

  function metadata(video, id) {
    const data = videoData(video.closest('#movie_player, .html5-video-player'));
    return {
      videoId: id,
      title: data.title || document.querySelector('ytd-watch-metadata h1, ytm-slim-video-metadata-renderer h1')?.textContent.trim()
        || document.title.replace(/^\(\d+\) | - YouTube$/g, '').trim() || id,
      author: data.author || document.querySelector('#owner #channel-name a, ytm-slim-owner-renderer .slim-owner-channel-name')?.textContent.trim() || '',
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    };
  }

  // Only the destination saved in Tampermonkey is used. Never read a host from YouTube.
  function request(url, op) {
    return new Promise((resolve, reject) => {
      const unavailable = () => reject(new Error('Сервер недоступен. Проверьте адрес и разрешения Tampermonkey.'));
      GM_xmlhttpRequest({
        method: op ? 'POST' : 'GET',
        url,
        anonymous: true,
        timeout: 10000,
        headers: op ? { 'Content-Type': 'application/json' } : { 'Cache-Control': 'no-cache' },
        data: op ? JSON.stringify({ ops: [op] }) : undefined,
        onerror: unavailable,
        onabort: unavailable,
        ontimeout: unavailable,
        onload(response) {
          if (response.status !== 200 && !(op && response.status === 409)) {
            reject(new Error(`Ошибка API (HTTP ${response.status}).`));
            return;
          }
          try {
            const body = JSON.parse(response.responseText);
            const account = op ? body.account : body;
            const result = op && body.results?.find(item => item.id === op.id);
            if (!account?.progress || !account.revisions ||
                (op && !['applied', 'duplicate', 'conflict'].includes(result?.status))) throw new Error();
            resolve({ account, result });
          } catch {
            reject(new Error('Проверьте адрес сервера и версию invidious-fe.'));
          }
        },
      });
    });
  }

  class Progress {
    constructor(id) {
      this.id = id;
      this.url = settings.base + '/api/custom-accounts?name=' + encodeURIComponent(settings.name);
      const url = new URL(location.href);
      this.explicitTime = url.searchParams.has('t') || url.searchParams.has('start') || /[#&]t=/.test(url.hash);
      this.retryAt = 0;
      this.revision = null;
      this.target = null;
      this.lastTime = 0;
      this.refresh = true;
    }

    // Only one request at a time. Coalesce newer samples, but retry a lost POST
    // with its original operation ID and revision, even if the player moved on.
    async sync() {
      if (this.busy || this.cancelled || Date.now() < this.retryAt) return;
      if (!this.pending && this.draft) {
        this.pending = { ...this.draft, expectedRevision: this.revision };
        this.draft = null;
      }
      const op = this.pending;
      if (!op && (!this.refresh || session !== this)) return;
      this.busy = true;
      if (!op) {
        this.refresh = false;
        this.reading = true;
        setStatus('Загружаем прогресс…');
      }
      try {
        const { account, result } = await request(this.url, op);
        const revision = account.revisions[this.id] ?? 0;
        if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Некорректная версия прогресса.');
        this.pending = null;
        const initial = this.revision === null;
        const changed = op ? result.status === 'conflict' : !initial && revision !== this.revision;
        this.revision = revision;
        if (changed || initial) {
          this.draft = null;
          this.latest = null;
          const entry = account.progress[this.id];
          this.hasEntry = !!entry;
          this.completed = false;
          this.lastTime = entry?.currentTime || 0;
          // YouTube handles timestamped links itself. A later remote removal
          // resets playback to zero even if the original link had a timestamp.
          if (changed || (this.lastTime > 0 && !this.explicitTime)) {
            this.target = this.lastTime;
            this.pauseForSync = changed;
          }
        }
        if (this === session) setStatus(changed ? 'Позиция обновлена с другого устройства.' : 'Синхронизация работает.');
      } catch (error) {
        if (!op) this.refresh = true;
        this.retryAt = Date.now() + 5000;
        if (this === session) setStatus(error.message, true);
      } finally {
        this.busy = this.reading = false;
      }
      if (this === session) this.sample('check');
      if (this.draft || this.refresh) this.sync();
    }

    sample(event) {
      const video = this.video;
      if (this.revision === null || this.reading || !isContent(video, this.id) || video.seeking) return;
      if (this.target !== null) {
        const target = Math.min(this.target, Math.max(0, video.duration - 1));
        if (this.pauseForSync) video.pause();
        this.pauseForSync = false;
        if (Math.abs(video.currentTime - target) >= 1) {
          try { video.currentTime = target; } catch { return; }
          if (Math.abs(video.currentTime - target) >= 1) return;
        }
        this.lastTime = video.currentTime;
        this.target = null;
        return;
      }
      if (event === 'check') return;
      const { currentTime, duration } = video;
      if (!Number.isFinite(currentTime) || currentTime < 0) return;
      const finished = video.ended || event === 'ended' || currentTime >= Math.max(duration - 5, 3);
      this.details ??= metadata(video, this.id);
      this.latest = { currentTime, duration, finished };
      if (event !== 'timeupdate' || finished || Math.abs(currentTime - this.lastTime) >= 5) this.save();
    }

    save() {
      if (!this.latest || this.reading || this.target !== null) return;
      const { currentTime, duration, finished } = this.latest;
      if (finished ? this.completed : (Math.abs(currentTime - this.lastTime) < 0.01 ||
          (currentTime < 3 && !this.hasEntry))) return;
      const op = {
        id: crypto.randomUUID(),
        videoId: this.id,
        type: finished ? 'remove' : 'upsert',
      };
      if (!finished) op.entry = { ...this.details, currentTime, duration, updatedAt: Date.now() };
      this.lastTime = currentTime;
      this.completed = finished;
      this.hasEntry = !finished;
      this.draft = op;
      this.sync();
    }
  }

  const host = document.createElement('div');
  host.id = 'tm-yt-sync';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; position: fixed; z-index: 2147483647;
      right: calc(16px + env(safe-area-inset-right, 0px));
      bottom: calc(70px + env(safe-area-inset-bottom, 0px)); }
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    button { min-height: 44px; padding: 0 15px; color: white; border: 0; border-radius: 24px;
      background: #373737; font-size: 15px; font-weight: 600; cursor: pointer;
      touch-action: manipulation; -webkit-user-select: none; -webkit-touch-callout: none; }
    button:active { filter: brightness(.8); }
    .tools { display: flex; gap: 8px; transition: opacity .2s; }
    .tools button { box-shadow: 0 3px 12px #0005; }
    .tools button:first-child, .save { background: #e60016; }
    .tools button:last-child { padding: 0; width: 44px; background: #242424; font-size: 24px; }
    .tools button.error { box-shadow: 0 0 0 3px #ffae42; }
    .tools button[aria-pressed=true] { background: #181818df; }
    .tools button[aria-pressed=true] + button { display: none; }
    :host([data-overlay]) { bottom: auto; top: calc(56px + env(safe-area-inset-top, 0px)); }
    :host([data-faded]) { pointer-events: none; }
    :host([data-faded]) .tools { opacity: 0; }
    dialog { width: min(390px, calc(100vw - 32px)); max-width: none; color-scheme: dark;
      background: #202020; color: white; border: 1px solid #444; border-radius: 20px;
      padding: 22px; font-size: 15px; line-height: 1.4; }
    dialog::backdrop { background: #0009; }
    h2 { font-size: 21px; margin: 0 0 16px; }
    label { display: block; margin-top: 12px; }
    input { width: 100%; font-size: 16px; padding: 11px; border-radius: 9px;
      margin-top: 5px; background: #101010; color: white; border: 1px solid #555; }
    p { font-size: 14px; color: #ccc; }
    .error { color: #ffba79; }
    footer { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
    footer button { padding: 0 12px; }
    .off { margin-right: auto; background: transparent; padding-left: 0; color: #ffadad; }
    @media (max-width: 395px) { .off { order: 1; width: 100%; } }
  `;
  root.append(style);

  function element(tag, text, className = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  }

  const tools = element('div', '', 'tools');
  const toggle = element('button', 'Только плеер');
  toggle.setAttribute('aria-pressed', 'false');
  const gear = element('button', '⚙︎');
  gear.setAttribute('aria-label', 'Настройки синхронизации');
  tools.append(toggle, gear);
  root.append(tools);
  for (const event of ['click', 'pointerdown', 'keydown', 'keyup']) {
    root.addEventListener(event, e => e.stopPropagation());
  }

  function setStatus(message, error = false) {
    if (message === status && error === gear.classList.contains('error')) return;
    status = message;
    gear.title = message;
    gear.classList.toggle('error', error);
    const info = root.querySelector('p');
    if (info) info.textContent = message;
  }

  function normalizeBase(value) {
    let url;
    try { url = new URL(value.trim()); } catch { return ''; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return '';
    const path = url.pathname.replace(/\/+$/, '').replace(/\/api(?:\/custom-accounts)?$/, '').replace(/\/+$/, '');
    return url.origin + path;
  }

  gear.onclick = () => {
    const dialog = element('dialog', '');
    dialog.setAttribute('aria-label', 'Синхронизация просмотра');
    dialog.append(element('h2', 'Синхронизация просмотра'));
    function field(title, value, placeholder) {
      const label = element('label', title);
      const input = element('input', '');
      input.value = value || '';
      input.placeholder = placeholder;
      input.autocapitalize = 'none';
      input.autocomplete = 'off';
      input.spellcheck = false;
      label.append(input);
      dialog.append(label);
      return input;
    }
    const server = field('Адрес invidious-fe', settings?.base, 'https://example.com');
    server.inputMode = 'url';
    const account = field('Имя профиля в invidious-fe', settings?.name, 'Мой профиль');
    const info = element('p', status);
    info.setAttribute('role', 'status');
    const error = element('div', '', 'error');
    error.setAttribute('role', 'alert');
    const row = element('footer', '');
    const cancel = element('button', 'Отмена');
    const disable = element('button', 'Отключить', 'off');
    const save = element('button', 'Сохранить', 'save');
    cancel.onclick = () => dialog.close();
    disable.onclick = () => apply(null);
    save.onclick = () => {
      const base = normalizeBase(server.value);
      const name = account.value.trim().replace(/\s+/g, ' ');
      if (!base) error.textContent = 'Укажите адрес с http:// или https:// без пароля и параметров.';
      else if (!name) error.textContent = 'Введите имя профиля.';
      else apply({ base, name });
    };
    function apply(value) {
      GM_setValue(SETTINGS, value);
      if (session) session.cancelled = true;
      session = null;
      settings = value;
      dialog.close();
      update();
    }
    if (settings) row.append(disable);
    row.append(cancel, save);
    dialog.append(error, info, row);
    root.append(dialog);
    dialog.onclose = () => {
      dialog.remove();
      reveal();
    };
    dialog.showModal();
  };

  // Hide siblings at every level, including the masthead and newly inserted
  // overlays. Keep the actual player in place so WebKit doesn't restart video.
  GM_addStyle(`
    [data-tm-yt-path] > :not([data-tm-yt-path], [data-tm-yt-player], #tm-yt-sync) {
      display: none !important;
    }
    html[data-tm-yt-only], body[data-tm-yt-path] {
      overflow: hidden !important; background: #000 !important;
    }
    [data-tm-yt-path], [data-tm-yt-player] {
      position: fixed !important; inset: 0 !important; margin: 0 !important;
      width: 100% !important; height: 100% !important; min-width: 0 !important;
      max-width: none !important; max-height: none !important; padding: 0 !important;
      transform: none !important; contain: none !important; clip-path: none !important;
      border-radius: 0 !important;
    }
    [data-tm-yt-player] { background: black !important; }
    [data-tm-yt-player] #movie_player, [data-tm-yt-player] .html5-video-container,
    [data-tm-yt-player] video {
      width: 100% !important; height: 100% !important; top: 0 !important; left: 0 !important;
      object-fit: contain !important;
    }
    [data-tm-yt-player] .ytp-fullscreen-quick-actions,
    [data-tm-yt-player] .ytp-fullscreen-grid { display: none !important; }
  `);

  let focused = null;
  let path = [];
  let scroll;
  let fadeTimer;

  function reveal() {
    if (!host.hasAttribute('data-overlay') && !fadeTimer) return;
    clearTimeout(fadeTimer);
    host.removeAttribute('data-faded');
    if (!host.hasAttribute('data-overlay')) {
      fadeTimer = null;
      return;
    }
    fadeTimer = setTimeout(() => {
      if (!findVideo()?.paused && !root.querySelector('dialog')) host.setAttribute('data-faded', '');
    }, 2600);
  }

  function focusPlayer(player) {
    if (player === focused && path.every((node, i) => node === (path[i - 1] || player).parentElement)) return;
    if (!focused) scroll = [window.scrollX, window.scrollY];
    focused?.removeAttribute('data-tm-yt-player');
    for (const node of path) node.removeAttribute('data-tm-yt-path');
    path = [];
    focused = player;
    document.documentElement.toggleAttribute('data-tm-yt-only', !!player);
    if (player) {
      player.setAttribute('data-tm-yt-player', '');
      for (let node = player.parentElement; node && node !== document.documentElement; node = node.parentElement) {
        node.setAttribute('data-tm-yt-path', '');
        path.push(node);
      }
    } else {
      window.scrollTo(...scroll);
    }
    toggle.textContent = player ? 'Вернуть страницу' : 'Только плеер';
    toggle.setAttribute('aria-pressed', String(!!player));
    positionTools();
    window.dispatchEvent(new Event('resize'));
  }

  function positionTools() {
    const full = document.fullscreenElement || document.webkitFullscreenElement;
    const container = full && full.tagName !== 'VIDEO' ? full : document.body;
    if (host.parentNode !== container) container.append(host);
    const overlay = !!(focused || full);
    if (overlay !== host.hasAttribute('data-overlay')) {
      host.toggleAttribute('data-overlay', overlay);
      reveal();
    }
  }

  toggle.onclick = () => focusPlayer(focused ? null : playerFor(findVideo()) || null);
  document.addEventListener('keydown', e => {
    if (focused && e.key === 'Escape' && !root.querySelector('dialog')) focusPlayer(null);
  });
  for (const event of ['pointerdown', 'pointermove', 'touchstart']) {
    document.addEventListener(event, reveal, { capture: true, passive: true });
  }

  function update() {
    const id = watchId();
    const video = id && findVideo();
    if (focused) focusPlayer(playerFor(video) || null);
    if (id) {
      positionTools();
      toggle.disabled = !video;
    } else {
      host.remove();
    }
    if (navigating) return;
    if (session && session.id !== id) {
      session.save();
      session = null;
    }
    if (!settings) {
      setStatus('Синхронизация отключена.');
      return;
    }
    if (!id || !video) return;
    if (!session) session = new Progress(id);
    if (session.video !== video) {
      if (session.video && session.target === null && !session.completed) {
        session.target = session.latest?.currentTime ?? session.lastTime;
      }
      session.video = video;
    }
    session.sync();
    session.sample('check');
  }

  function flush() {
    session?.sample('flush');
  }

  function refresh() {
    update();
    if (session && !session.reading) {
      session.refresh = true;
      session.sync();
    }
  }

  function ready() {
    clearTimeout(navigationTimer);
    navigating = false;
    update();
  }

  window.addEventListener('yt-navigate-start', () => {
    flush();
    navigating = true;
    clearTimeout(navigationTimer);
    navigationTimer = setTimeout(ready, 5000);
  });
  window.addEventListener('yt-navigate-finish', ready);
  for (const event of ['yt-page-data-updated', 'popstate']) window.addEventListener(event, update);
  for (const event of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(event, update);
  for (const event of ['loadedmetadata', 'playing', 'pause', 'timeupdate', 'seeked', 'ended']) {
    document.addEventListener(event, e => {
      if (e.target.tagName !== 'VIDEO') return;
      if (event === 'loadedmetadata') mediaSources.delete(e.target);
      if (event === 'loadedmetadata' || event === 'playing') update();
      if (e.target === session?.video && !['loadedmetadata', 'playing'].includes(event)) session.sample(event);
      if (event === 'pause' || event === 'playing') reveal();
    }, true);
  }
  window.addEventListener('pagehide', flush);
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  document.addEventListener('visibilitychange', () => document.hidden ? flush() : refresh());

  // YouTube sometimes swaps the player without a navigation event.
  setInterval(update, 1000);
  update();
})();
