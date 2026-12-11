(function () {
  const CREDS_KEY = 'anyscreen_device_creds';
  const CACHE_KEY = 'anyscreen_last_playlist';
  const HEARTBEAT_MS = 5000;
  const PREVIEW_MS = 5000;
  const PREVIEW_AFTER_CHANGE_MS = 500;
  const PREVIEW_MAX_SIDE = 320;
  const VIDEO_STALL_GRACE_MS = 15000;
  const WEBSITE_LONG_SIDE = 1920;
  const WEBSITE_SHORT_SIDE = 1080;
  const WEBSITE_MAX_AGE_MS = 5 * 60 * 1000;
  const WEBSITE_SETTLE_MS = 8000;
  const WEBSITE_REFRESH_TIMEOUT_MS = 60000;
  const MAX_LIVE_WEBSITES = 3;

  const stage = document.getElementById('stage');
  const pairingOverlay = document.getElementById('pairing');
  const pairingCodeEl = document.getElementById('pairing-code');
  const pairingCountdownEl = document.getElementById('pairing-countdown');

  const slotA = document.createElement('div');
  slotA.className = 'slot';
  const slotB = document.createElement('div');
  slotB.className = 'slot';
  stage.appendChild(slotA);
  stage.appendChild(slotB);

  let creds = JSON.parse(localStorage.getItem(CREDS_KEY) || 'null');
  let socket = null;
  let playlist = null;
  let useSchedule = false;
  let currentIndex = 0;
  let advanceTimer = null;
  let lastItem = null;
  let lastVideoTime = null;
  let heartbeatTimer = null;
  let previewTimer = null;
  let previewSoonTimer = null;
  let previewCanvas = null;
  let lastPreviewKey = null;
  let pairingCountdownTimer = null;
  let pairingExpiresAt = null;
  let sweepTimer = null;
  let activeSlot = null;
  let slotBuild = 0;
  let reloadTimer = null;
  let reloadTimerSeconds = 0;
  const websites = new Map();

  function startSweep(boxes) {
    stopSweep();
    const ON_MS = 500;
    const GAP_MS = 220;
    const ALL_ON_MS = 700;
    const ALL_GAP_MS = 320;

    function step(index) {
      if (index < boxes.length) {
        boxes[index].classList.add('lit');
        sweepTimer = setTimeout(() => {
          boxes[index].classList.remove('lit');
          sweepTimer = setTimeout(() => step(index + 1), GAP_MS);
        }, ON_MS);
      } else {
        boxes.forEach((box) => box.classList.add('lit'));
        sweepTimer = setTimeout(() => {
          boxes.forEach((box) => box.classList.remove('lit'));
          sweepTimer = setTimeout(() => step(0), ALL_GAP_MS);
        }, ALL_ON_MS);
      }
    }

    step(0);
  }

  function stopSweep() {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }

  function showPairing(code) {
    pairingCodeEl.innerHTML = '';
    const digits = String(code).split('');
    const boxes = digits.map((digit, index) => {
      const box = document.createElement('div');
      box.className = 'code-digit';

      const value = document.createElement('span');
      value.className = 'code-digit-value';
      value.textContent = digit;
      value.style.animationDelay = `${index * 0.06}s`;
      box.appendChild(value);

      pairingCodeEl.appendChild(box);
      return box;
    });
    pairingOverlay.hidden = false;
    startSweep(boxes);
  }

  function hidePairing() {
    pairingOverlay.hidden = true;
    stopSweep();
  }

  function startPairingCountdown(expiresAt) {
    pairingExpiresAt = expiresAt;
    clearInterval(pairingCountdownTimer);
    updatePairingCountdown();
    pairingCountdownTimer = setInterval(updatePairingCountdown, 1000);
  }

  function stopPairingCountdown() {
    clearInterval(pairingCountdownTimer);
    pairingCountdownTimer = null;
    pairingExpiresAt = null;
  }

  function updatePairingCountdown() {
    const remainingMs = pairingExpiresAt - Date.now();
    if (remainingMs <= 0) {
      stopPairingCountdown();
      stopPairCheck();
      socket.disconnect();
      connect();
      return;
    }
    const totalSeconds = Math.ceil(remainingMs / 1000);
    const mm = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const ss = String(totalSeconds % 60).padStart(2, '0');
    if (pairingCountdownEl) pairingCountdownEl.textContent = `${mm}:${ss}`;
  }

  function setCreds(next) {
    creds = next;
    if (next) localStorage.setItem(CREDS_KEY, JSON.stringify(next));
    else localStorage.removeItem(CREDS_KEY);
  }

  function clearAdvanceTimer() {
    if (advanceTimer) clearTimeout(advanceTimer);
    advanceTimer = null;
  }

  function advance() {
    currentIndex += 1;
    playCurrent();
  }

  function websiteKey(item) {
    return `${item.contentId}|${item.url}`;
  }

  function clearWebsiteReload() {
    if (reloadTimer) clearInterval(reloadTimer);
    reloadTimer = null;
    reloadTimerSeconds = 0;
  }

  function scheduleWebsiteReload(item) {
    clearWebsiteReload();
    reloadTimerSeconds = item.reloadSeconds || 0;
    if (reloadTimerSeconds) reloadTimer = setInterval(() => refreshWebsite(item), reloadTimerSeconds * 1000);
  }

  function fitWebsite(iframe) {
    const width = stage.offsetWidth;
    const height = stage.offsetHeight;
    if (!width || !height) return;
    const portrait = height > width;
    const scale = Math.min(
      width / (portrait ? WEBSITE_SHORT_SIDE : WEBSITE_LONG_SIDE),
      height / (portrait ? WEBSITE_LONG_SIDE : WEBSITE_SHORT_SIDE),
    );
    iframe.style.width = `${width / scale}px`;
    iframe.style.height = `${height / scale}px`;
    iframe.style.transform = `scale(${scale})`;
  }

  function createWebsiteFrame() {
    const iframe = document.createElement('iframe');
    fitWebsite(iframe);
    return iframe;
  }

  new ResizeObserver(() => stage.querySelectorAll('iframe').forEach(fitWebsite)).observe(stage);

  function createWebsiteSlot(item, onLoad) {
    const slot = document.createElement('div');
    slot.className = 'slot';
    const iframe = createWebsiteFrame();
    iframe.addEventListener('load', onLoad, { once: true });
    iframe.src = item.url;
    slot.appendChild(iframe);
    stage.appendChild(slot);
    return slot;
  }

  function ensureWebsite(item) {
    const key = websiteKey(item);
    let site = websites.get(key);
    if (!site) {
      site = { loaded: false, loadedAt: Date.now(), onLoad: null, refreshing: null, refreshStartedAt: 0 };
      site.slot = createWebsiteSlot(item, () => {
        site.loaded = true;
        if (site.onLoad) site.onLoad();
      });
      websites.set(key, site);
    }
    return site;
  }

  function refreshWebsite(item) {
    const key = websiteKey(item);
    const site = websites.get(key);
    if (!site || !navigator.onLine) return;
    if (site.refreshing) {
      if (Date.now() - site.refreshStartedAt < WEBSITE_REFRESH_TIMEOUT_MS) return;
      site.refreshing.remove();
    }
    site.refreshStartedAt = Date.now();
    const fresh = createWebsiteSlot(item, () => setTimeout(() => {
      if (websites.get(key) !== site || site.refreshing !== fresh) return;
      const old = site.slot;
      site.slot = fresh;
      site.refreshing = null;
      site.loaded = true;
      site.loadedAt = Date.now();
      if (activeSlot === old) activateSlot(fresh);
      setTimeout(() => old.remove(), 450);
    }, WEBSITE_SETTLE_MS));
    site.refreshing = fresh;
  }

  function upcomingWebsites() {
    const items = (playlist && playlist.items) || [];
    const upcoming = new Map();
    for (let i = 0; i < items.length && upcoming.size < MAX_LIVE_WEBSITES; i += 1) {
      const item = items[(currentIndex + i) % items.length];
      if (item.type === 'website') upcoming.set(websiteKey(item), item);
    }
    return upcoming;
  }

  function pruneWebsites() {
    const keep = upcomingWebsites();
    websites.forEach((site, key) => {
      if (keep.has(key) || site.slot === activeSlot) return;
      site.slot.remove();
      if (site.refreshing) site.refreshing.remove();
      websites.delete(key);
    });
  }

  function preloadWebsites() {
    pruneWebsites();
    upcomingWebsites().forEach((item) => {
      const site = ensureWebsite(item);
      const maxAge = item.reloadSeconds ? item.reloadSeconds * 1000 : WEBSITE_MAX_AGE_MS;
      const isCurrent = lastItem && lastItem.type === 'website' && websiteKey(lastItem) === websiteKey(item);
      if (!isCurrent && site.loaded && Date.now() - site.loadedAt >= maxAge) refreshWebsite(item);
    });
  }

  function showingWebsite(item) {
    return !!activeSlot && item?.type === 'website' && websites.get(websiteKey(item))?.slot === activeSlot;
  }

  function nextSlotEl() {
    return activeSlot === slotA ? slotB : slotA;
  }

  function stopVideosIn(el) {
    el.querySelectorAll('video').forEach((v) => {
      v.pause();
      v.removeAttribute('src');
      v.load();
    });
  }

  function activateSlot(target) {
    const previous = activeSlot;
    target.classList.add('active');
    if (previous && previous !== target) previous.classList.remove('active');
    activeSlot = target;
    schedulePreviewCapture(target.querySelector('.idle') ? 0 : PREVIEW_AFTER_CHANGE_MS);
    setTimeout(pruneWebsites, 450);
    if (previous === target || (previous !== slotA && previous !== slotB)) return;
    const previousBuild = previous.dataset.build;
    setTimeout(() => {
      if (previous.dataset.build !== previousBuild) return;
      stopVideosIn(previous);
      previous.innerHTML = '';
    }, 450);
  }

  function playCurrent() {
    clearAdvanceTimer();
    const items = playlist && playlist.items;
    const upcoming = items && items.length ? items[currentIndex % items.length] : null;
    if (showingWebsite(upcoming)) {
      lastItem = upcoming;
      if (reloadTimerSeconds !== (upcoming.reloadSeconds || 0)) scheduleWebsiteReload(upcoming);
      advanceTimer = setTimeout(advance, (upcoming.durationSeconds || 30) * 1000);
      preloadWebsites();
      sendHeartbeat();
      return;
    }
    clearWebsiteReload();
    const build = ++slotBuild;
    const target = nextSlotEl();
    if (upcoming?.type !== 'website') {
      stopVideosIn(target);
      target.innerHTML = '';
      target.dataset.build = String(build);
    }

    if (!upcoming) {
      lastItem = null;
      const idle = document.createElement('div');
      idle.className = 'idle';
      idle.textContent = useSchedule ? 'No scheduled automation is set up for this period' : 'Waiting for content';
      target.appendChild(idle);
      activateSlot(target);
      sendHeartbeat();
      return;
    }

    const item = upcoming;
    lastItem = item;
    lastVideoTime = null;

    if (item.type === 'video') {
      const video = document.createElement('video');
      video.autoplay = true;
      video.muted = !!item.muted;
      video.playsInline = true;
      video.addEventListener('ended', advance);
      video.addEventListener('error', () => { advanceTimer = setTimeout(advance, 3000); });
      video.addEventListener('loadedmetadata', () => {
        const safetyMs = isFinite(video.duration) ? video.duration * 1000 + VIDEO_STALL_GRACE_MS : 10 * 60 * 1000;
        advanceTimer = setTimeout(advance, safetyMs);
      });

      let revealed = false;
      const reveal = () => {
        if (revealed) return;
        revealed = true;
        activateSlot(target);
      };
      video.addEventListener('canplay', reveal, { once: true });
      setTimeout(reveal, 4000);

      target.appendChild(video);
      video.src = item.url;

      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          video.muted = true;
          video.play().catch(() => {});
        });
      }
    } else if (item.type === 'image') {
      const img = document.createElement('img');
      let revealed = false;
      const reveal = () => {
        if (revealed) return;
        revealed = true;
        activateSlot(target);
      };
      img.addEventListener('load', reveal, { once: true });
      img.addEventListener('error', reveal, { once: true });
      setTimeout(reveal, 4000);
      target.appendChild(img);
      img.src = item.url;
      advanceTimer = setTimeout(advance, (item.durationSeconds || 10) * 1000);
    } else if (item.type === 'website') {
      const site = ensureWebsite(item);
      let revealed = false;
      const reveal = () => {
        if (revealed || slotBuild !== build) return;
        revealed = true;
        activateSlot(site.slot);
        scheduleWebsiteReload(item);
      };
      if (site.loaded) {
        reveal();
      } else {
        site.onLoad = reveal;
        setTimeout(reveal, 3000);
      }
      advanceTimer = setTimeout(advance, (item.durationSeconds || 30) * 1000);
    }

    preloadWebsites();
    sendHeartbeat();
  }

  async function fetchAndPlayPlaylist() {
    try {
      const res = await fetch('/api/devices/me/playlist', {
        headers: { Authorization: `Device ${creds.token}` },
      });
      if (!res.ok) throw new Error('playlist fetch failed');
      const data = await res.json();
      playlist = data.playlist;
      useSchedule = !!data.useSchedule;
      applyRotation(data.rotation);
      applyAutoscale(data.autoscale);
      localStorage.setItem(CACHE_KEY, JSON.stringify({ playlist, useSchedule, rotation: data.rotation, autoscale: data.autoscale }));
    } catch (err) {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      playlist = cached ? cached.playlist : null;
      useSchedule = !!cached?.useSchedule;
      applyRotation(cached ? cached.rotation : 0);
      applyAutoscale(cached ? cached.autoscale : true);
    }
    currentIndex = 0;
    playCurrent();
  }

  function applyRotation(rotation) {
    const valid = [0, 90, 180, 270];
    stage.dataset.rotation = String(valid.includes(rotation) ? rotation : 0);
  }

  function applyAutoscale(autoscale) {
    stage.classList.toggle('autoscale', autoscale !== false);
  }

  function computePlaying() {
    const videoEl = activeSlot?.querySelector('video');
    if (!videoEl || videoEl.ended) return true;
    if (lastVideoTime === null) {
      lastVideoTime = videoEl.currentTime;
      return true;
    }
    const stalled = videoEl.paused || videoEl.currentTime === lastVideoTime;
    lastVideoTime = videoEl.currentTime;
    return !stalled;
  }

  function sendHeartbeat() {
    if (!socket || !socket.connected) return;
    socket.emit('heartbeat', {
      itemName: lastItem ? lastItem.name : null,
      itemType: lastItem ? lastItem.type : null,
      playing: computePlaying(),
      telemetry: {},
    });
  }

  function startHeartbeat() {
    clearInterval(heartbeatTimer);
    sendHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
  }

  function previewFrameSize() {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    if (!width || !height) return null;
    const scale = PREVIEW_MAX_SIDE / Math.max(width, height);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  }

  function drawPreview(el, mediaWidth, mediaHeight) {
    const frame = previewFrameSize();
    if (!frame) return null;
    if (!previewCanvas) previewCanvas = document.createElement('canvas');
    previewCanvas.width = frame.width;
    previewCanvas.height = frame.height;
    const ctx = previewCanvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, frame.width, frame.height);
    if (mediaWidth > 0 && mediaHeight > 0) {
      const fit = getComputedStyle(el).objectFit === 'cover' ? Math.max : Math.min;
      const scale = fit(frame.width / mediaWidth, frame.height / mediaHeight);
      const drawWidth = mediaWidth * scale;
      const drawHeight = mediaHeight * scale;
      ctx.drawImage(el, (frame.width - drawWidth) / 2, (frame.height - drawHeight) / 2, drawWidth, drawHeight);
    }
    return { url: previewCanvas.toDataURL('image/jpeg', 0.5), width: frame.width, height: frame.height };
  }

  function mediaPreview(el, mediaWidth, mediaHeight) {
    try {
      return drawPreview(el, mediaWidth, mediaHeight);
    } catch (err) {
      previewCanvas = null;
      const src = el.tagName === 'IMG' ? el.currentSrc || el.src : '';
      return /^https?:/i.test(src) && mediaWidth > 0 && mediaHeight > 0
        ? { url: src, width: mediaWidth, height: mediaHeight }
        : { none: true };
    }
  }

  function hostnameOf(url) {
    try {
      return new URL(url).hostname || url;
    } catch {
      return url;
    }
  }

  function sendPreview(payload) {
    if (!payload) return;
    const key = JSON.stringify(payload);
    if (key === lastPreviewKey) return;
    lastPreviewKey = key;
    socket.emit('preview', payload);
  }

  function capturePreview() {
    if (!socket || !socket.connected) return;
    const el = activeSlot?.firstElementChild;
    if (!el) return;

    if (el.classList.contains('idle')) {
      sendPreview({ idle: true, message: el.textContent });
    } else if (el.tagName === 'IFRAME') {
      sendPreview({ site: hostnameOf(el.src) });
    } else if (el.tagName === 'IMG') {
      if (el.complete) sendPreview(mediaPreview(el, el.naturalWidth, el.naturalHeight));
    } else if (el.tagName === 'VIDEO') {
      if (el.readyState >= 2) sendPreview(mediaPreview(el, el.videoWidth, el.videoHeight));
    }
  }

  function startPreviewCapture() {
    clearTimeout(previewSoonTimer);
    clearInterval(previewTimer);
    capturePreview();
    previewTimer = setInterval(capturePreview, PREVIEW_MS);
  }

  function schedulePreviewCapture(delayMs) {
    clearInterval(previewTimer);
    clearTimeout(previewSoonTimer);
    previewSoonTimer = setTimeout(startPreviewCapture, delayMs);
  }

  let pairCheckTimer = null;

  function startPairCheck() {
    clearInterval(pairCheckTimer);
    pairCheckTimer = setInterval(() => {
      if (socket && socket.connected) socket.emit('pair:check');
    }, 30000);
  }

  function stopPairCheck() {
    clearInterval(pairCheckTimer);
    pairCheckTimer = null;
  }

  function connect() {
    const auth = creds ? { deviceId: creds.deviceId, token: creds.token } : { kind: 'web' };
    socket = io('/device', { auth });

    socket.on('pair:code', ({ code, expiresAt }) => {
      showPairing(code);
      startPairCheck();
      startPairingCountdown(expiresAt);
    });

    socket.on('pair:expired', () => {
      stopPairCheck();
      stopPairingCountdown();
      socket.disconnect();
      connect();
    });

    socket.on('pair:success', ({ deviceId, token }) => {
      stopPairCheck();
      stopPairingCountdown();
      setCreds({ deviceId, token });
      hidePairing();
      socket.disconnect();
      connect();
    });

    socket.on('authenticated', () => {
      hidePairing();
      fetchAndPlayPlaylist();
      startHeartbeat();
      lastPreviewKey = null;
      startPreviewCapture();
    });

    socket.on('auth:error', () => {
      setCreds(null);
      socket.disconnect();
      connect();
    });

    socket.on('playlist:update', fetchAndPlayPlaylist);

    socket.on('command', ({ type }) => {
      if (type === 'refresh') {
        location.reload();
      } else if (type === 'clear_cache') {
        caches.keys()
          .then((names) => Promise.all(names.map((name) => caches.delete(name))))
          .finally(() => location.reload());
      }
    });
  }

  connect();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/player/sw.js', { scope: '/' }).catch(() => {});
  }
})();
