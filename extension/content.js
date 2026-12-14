/* Dot Download — content script for ChatGPT Dots.
 *
 * Only resource cards that contain an explicit download button are handled.
 * Ordinary links and citations in replies are deliberately ignored.
 */
(function () {
  'use strict';

  const DD = globalThis.DotDownload;
  if (!DD || !DD.isTargetPage(location.href)) return;
  if (window.__dotDownloadContentLoaded) return;
  window.__dotDownloadContentLoaded = true;

  const RESOURCE_CARD_SELECTOR = '[class*="resource-card"]';
  const BUTTON_SELECTOR = 'button, [role="button"]';
  const BUTTON_LABEL_SELECTOR = 'button[aria-label], button[title], [role="button"][aria-label], [role="button"][title]';

  const DOWNLOAD_PREFIX_RE = /^\s*(?:下载|download)\s*(?:文件)?\s*[:：]?\s*/i;
  const OPEN_PREFIX_RE = /^\s*(?:打开|open)\s*(?:文件)?\s*[:：]?\s*/i;

  const MAX_ITEMS = 500;
  const BASELINE_MIN_DELAY = 3500;
  const BASELINE_QUIET_MS = 1000;
  const BASELINE_MAX_DELAY = 10000;

  const EXT_ALT = Object.keys(DD.EXT_KIND)
    .sort((a, b) => b.length - a.length)
    .join('|');

  const FILENAME_TOKEN_RE = new RegExp(
    String.raw`([^\s"'“”‘’<>|\\/:*?()\[\]{}，。；;、]+?\.(?:${EXT_ALT}))(?=$|[\s"'“”‘’<>|()\[\]{}，。；;、:：])`,
    'i'
  );

  const items = new Map();
  const idToKey = new Map();

  let settings = DD.defaultSettings();
  let pausedSites = [];
  let initialized = false;
  let observer = null;
  let scanTimer = null;
  let scanInterval = null;
  let baselineTimer = null;
  let urlTimer = null;

  let currentPath = location.pathname;
  let monitoringActive = DD.isTargetPage(location.href);
  let baselineReady = false;
  let baselineKeys = new Set();
  let ignoredHistoryCount = 0;
  let baselineStartedAt = 0;
  let lastMutationAt = 0;

  chrome.storage.onChanged.addListener(handleStorageChange);
  chrome.runtime.onMessage.addListener(handleMessage);

  chrome.storage.local.get(['settings', 'pausedSites'])
    .then((stored) => {
      settings = DD.mergeSettings(stored.settings);
      pausedSites = Array.isArray(stored.pausedSites) ? stored.pausedSites : [];
    })
    .catch(() => {})
    .finally(() => {
      initialized = true;
      startMonitoring();
    });

  function startMonitoring() {
    if (!initialized || !monitoringActive) return;
    if (observer) return;

    lastMutationAt = Date.now();
    baselineStartedAt = Date.now();
    observer = new MutationObserver(() => {
      lastMutationAt = Date.now();
      if (!monitoringActive || !settings.enabled || !baselineReady) return;
      scheduleScan(500);
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        'aria-label', 'title', 'disabled', 'aria-disabled',
        'data-filename', 'data-name'
      ]
    });

    baselineTimer = setInterval(checkBaseline, 400);
    urlTimer = setInterval(checkPageLocation, 1000);
    scanInterval = setInterval(() => {
      if (settings.enabled) scanPage();
    }, 8000);
  }

  function checkBaseline() {
    if (!initialized || !monitoringActive || baselineReady) return;
    if (!DD.isTargetPage(location.href)) return;

    if (!pageLooksReady()) {
      baselineStartedAt = Date.now();
      return;
    }

    const elapsed = Date.now() - baselineStartedAt;
    const quiet = Date.now() - lastMutationAt;
    if (
      (elapsed >= BASELINE_MIN_DELAY && quiet >= BASELINE_QUIET_MS) ||
      elapsed >= BASELINE_MAX_DELAY
    ) {
      establishBaseline();
    }
  }

  function pageLooksReady() {
    const title = document.title || '';
    if (/请稍候|just a moment|checking your browser|verifying you are human|cloudflare/i.test(title)) {
      return false;
    }
    const body = document.body;
    if (!body) return false;
    const text = String(body.innerText || '').trim();
    return text.length >= 10;
  }

  function establishBaseline() {
    if (baselineReady || !monitoringActive) return;

    const names = new Set();
    for (const card of document.querySelectorAll(RESOURCE_CARD_SELECTOR)) {
      if (!isVisible(card)) continue;
      const file = fileFromCard(card);
      if (file) names.add(file.filename.toLowerCase());
    }

    for (const button of collectDownloadButtons()) {
      if (!isVisible(button)) continue;
      const card = findResourceCard(button);
      if (!card) continue;
      const file = fileFromButton(button, card);
      if (file) names.add(file.filename.toLowerCase());
    }

    baselineKeys = names;
    ignoredHistoryCount = names.size;
    baselineReady = true;
    emitState();
  }

  function checkPageLocation() {
    const path = location.pathname;
    if (path === currentPath) return;
    currentPath = path;

    if (!DD.isTargetPage(location.href)) {
      monitoringActive = false;
      baselineReady = false;
      baselineKeys = new Set();
      ignoredHistoryCount = 0;
      resetItems();
      emitState();
      return;
    }

    monitoringActive = true;
    baselineReady = false;
    baselineKeys = new Set();
    ignoredHistoryCount = 0;
    resetItems();
    baselineStartedAt = Date.now();
    lastMutationAt = Date.now();
    emitState();
  }

  function resetItems() {
    items.clear();
    idToKey.clear();
  }

  function scheduleScan(delay) {
    if (scanTimer || !settings.enabled || !baselineReady || !monitoringActive) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (settings.enabled) scanPage();
    }, delay || 500);
  }

  function handleStorageChange(changes, area) {
    if (area !== 'local') return;
    let settingsChanged = false;
    let pauseChanged = false;

    if (changes.settings) {
      const previous = settings;
      settings = DD.mergeSettings(changes.settings.newValue);
      settingsChanged = true;
      pruneDisabledCategories();
      if (settings.enabled && !observer) startMonitoring();
      if (settings.enabled && (!previous.enabled || !previous.autoDownload)) {
        scanPage();
      }
    }

    if (changes.pausedSites) {
      pausedSites = Array.isArray(changes.pausedSites.newValue)
        ? changes.pausedSites.newValue
        : [];
      pauseChanged = true;
    }

    if (settingsChanged || pauseChanged) {
      emitState();
      autoDownloadAllReady();
      if (settingsChanged && settings.enabled) scheduleScan(100);
    }
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'dot:get-state') {
      sendResponse({ ok: true, state: getState() });
      return false;
    }

    if (message.type === 'dot:rescan') {
      ensureObserver();
      if (!baselineReady) {
        establishBaseline();
      } else {
        scanPage(true);
        autoDownloadAllReady();
      }
      sendResponse({ ok: true, state: getState() });
      return false;
    }

    if (message.type === 'dot:download-item') {
      const key = idToKey.get(String(message.id || ''));
      const item = key ? items.get(key) : null;
      if (!item) {
        sendResponse({ ok: false, code: 'not-found', state: getState() });
        return false;
      }
      requestDownload(item, true)
        .then((result) => {
          sendResponse({
            ok: Boolean(result && result.ok),
            code: (result && result.code) || 'unknown',
            message: result && result.message || '',
            state: getState()
          });
        })
        .catch((error) => {
          sendResponse({
            ok: false,
            code: 'error',
            message: error && error.message ? error.message : String(error),
            state: getState()
          });
        });
      return true;
    }

    return false;
  }

  function ensureObserver() {
    if (!observer) startMonitoring();
  }

  function scanPage(force) {
    if (!initialized || !baselineReady || !monitoringActive) return;
    if (!DD.isTargetPage(location.href)) return;
    if (!settings.enabled && !force) return;
    if (items.size >= MAX_ITEMS) return;

    const added = [];

    for (const button of collectDownloadButtons()) {
      if (items.size >= MAX_ITEMS) break;
      if (!isVisible(button)) continue;
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') continue;

      const card = findResourceCard(button);
      if (!card) continue;

      const file = fileFromButton(button, card);
      if (!file) continue;
      if (!settings.categories[file.kind]) continue;

      const key = file.filename.toLowerCase();
      if (baselineKeys.has(key)) continue;
      if (items.has(key)) continue;

      const item = {
        id: uniqueId(key),
        key,
        filename: file.filename,
        kind: file.kind,
        ext: file.ext,
        status: 'ready',
        error: '',
        discoveredAt: Date.now(),
        button
      };
      items.set(key, item);
      idToKey.set(item.id, key);
      added.push(item);
    }

    if (added.length) {
      emitState();
      for (const item of added) {
        if (shouldAutoDownload()) requestDownload(item, false);
      }
    }
  }

  function shouldAutoDownload() {
    if (!settings.enabled || !settings.autoDownload) return false;
    if (!monitoringActive || !DD.isTargetPage(location.href)) return false;
    if (pausedSites.includes(location.origin)) return false;
    return true;
  }

  function autoDownloadAllReady() {
    if (!shouldAutoDownload() || !baselineReady) return;
    const ready = [];
    for (const item of items.values()) {
      if (item.status === 'ready') ready.push(item);
    }
    for (const item of ready) {
      requestDownload(item, false);
    }
  }

  async function requestDownload(item, force) {
    if (!item) return { ok: false, code: 'not-found' };
    if (item.status === 'requesting') return { ok: false, code: 'busy' };
    if (!force && item.status === 'downloaded') {
      return { ok: false, code: 'duplicate' };
    }

    const button = findButtonForItem(item);
    if (!button) {
      return fail(item, '下载按钮已不可用');
    }
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
      return fail(item, '下载按钮当前不可用');
    }

    item.status = 'requesting';
    item.error = '';
    emitState();

    try {
      item.button = button;
      button.click();
      item.status = 'downloaded';
      item.error = '';
      emitState();
      return { ok: true, code: 'page-triggered' };
    } catch (error) {
      return fail(item, error && error.message ? error.message : '页面下载按钮触发失败');
    }
  }

  function fail(item, message) {
    item.status = 'failed';
    item.error = String(message || '下载失败').slice(0, 180);
    emitState();
    return { ok: false, code: 'failed', message: item.error };
  }

  function findButtonForItem(item) {
    if (item.button && item.button.isConnected) {
      return item.button;
    }
    const key = String(item.filename || '').toLowerCase();
    for (const button of collectDownloadButtons()) {
      if (!isVisible(button)) continue;
      const card = findResourceCard(button);
      if (!card) continue;
      const file = fileFromButton(button, card);
      if (file && file.filename.toLowerCase() === key) {
        return button;
      }
    }
    return null;
  }

  function collectDownloadButtons() {
    const result = [];
    const seen = new Set();
    for (const button of document.querySelectorAll(BUTTON_SELECTOR)) {
      if (!isDownloadButton(button)) continue;
      if (seen.has(button)) continue;
      seen.add(button);
      result.push(button);
    }
    return result;
  }

  function isDownloadButton(button) {
    if (!(button instanceof Element)) return false;
    const labels = getButtonLabels(button);
    if (labels.some((label) => DOWNLOAD_PREFIX_RE.test(label))) return true;
    if (labels.some((label) => OPEN_PREFIX_RE.test(label))) return false;

    const use = button.querySelector('use');
    if (!use) return false;
    const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
    return /arrow-down|download/i.test(href);
  }

  function findResourceCard(button) {
    if (!(button instanceof Element)) return null;

    const byClass = button.closest(RESOURCE_CARD_SELECTOR);
    if (byClass) return byClass;

    let parent = button.parentElement;
    for (let depth = 0; parent && depth < 4; depth += 1, parent = parent.parentElement) {
      for (const other of parent.querySelectorAll(BUTTON_LABEL_SELECTOR)) {
        if (other === button) continue;
        const labels = getButtonLabels(other);
        if (labels.some((label) => OPEN_PREFIX_RE.test(label))) {
          return parent;
        }
      }
    }
    return null;
  }

  function fileFromButton(button, card) {
    for (const label of getButtonLabels(button)) {
      if (!DOWNLOAD_PREFIX_RE.test(label)) continue;
      const rest = label.replace(DOWNLOAD_PREFIX_RE, '');
      const file = targetFileFromText(rest);
      if (file) return file;
    }
    return fileFromCard(card);
  }

  function fileFromCard(card) {
    if (!(card instanceof Element)) return null;

    for (const element of card.querySelectorAll('[title]')) {
      if (!isVisible(element)) continue;
      const file = targetFileFromText(stripOpenOrDownloadPrefix(element.getAttribute('title')));
      if (file) return file;
    }

    for (const element of card.querySelectorAll('[aria-label]')) {
      if (!isVisible(element)) continue;
      const file = targetFileFromText(stripOpenOrDownloadPrefix(element.getAttribute('aria-label')));
      if (file) return file;
    }

    const text = String(card.innerText || '').replace(/\s+/g, ' ').trim();
    return targetFileFromText(text);
  }

  function stripOpenOrDownloadPrefix(value) {
    let text = String(value == null ? '' : value).trim();
    if (OPEN_PREFIX_RE.test(text)) text = text.replace(OPEN_PREFIX_RE, '');
    if (DOWNLOAD_PREFIX_RE.test(text)) text = text.replace(DOWNLOAD_PREFIX_RE, '');
    return text.trim();
  }

  function targetFileFromText(value) {
    let text = String(value == null ? '' : value).trim();
    if (!text) return null;
    text = text.replace(/^["'`“”‘’\s]+|["'`“”‘’\s]+$/g, '');

    let name = DD.basename(text);
    if (DD.kindOfName(name)) return buildFile(name);

    const match = text.match(FILENAME_TOKEN_RE);
    if (match && match[1]) {
      name = DD.basename(match[1]);
      if (DD.kindOfName(name)) return buildFile(name);
    }
    return null;
  }

  function buildFile(name) {
    const ext = DD.extOfName(name) || DD.defaultExtForKind(DD.kindOfName(name));
    const filename = DD.sanitizeFilename(name, ext, 'resource-card');
    const kind = DD.kindOfName(filename);
    if (!kind) return null;
    return {
      filename,
      kind,
      ext: DD.extOfName(filename)
    };
  }

  function getButtonLabels(button) {
    const labels = [];
    for (const attribute of ['aria-label', 'title']) {
      const value = button.getAttribute(attribute);
      if (value) labels.push(String(value).trim());
    }
    return labels;
  }

  function isVisible(element) {
    if (!(element instanceof Element)) return false;
    if (!element.isConnected) return false;
    if (element.closest('[hidden]')) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    return element.getClientRects().length > 0;
  }

  function uniqueId(key) {
    const base = `dd_${hashString(key).slice(0, 10)}`;
    let id = base;
    let attempt = 0;
    while (idToKey.has(id) && idToKey.get(id) !== key) {
      attempt += 1;
      id = `${base}_${attempt}`;
    }
    return id;
  }

  function hashString(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function pruneDisabledCategories() {
    for (const [key, item] of items) {
      if (!settings.categories[item.kind]) {
        items.delete(key);
        idToKey.delete(item.id);
      }
    }
  }

  function sendBackground(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            resolve({ ok: false, code: 'runtime-error', message: error.message });
          } else {
            resolve(response || { ok: false, code: 'no-response' });
          }
        });
      } catch (error) {
        resolve({
          ok: false,
          code: 'runtime-error',
          message: error && error.message ? error.message : String(error)
        });
      }
    });
  }

  function getCounts() {
    const counts = { total: items.size, ready: 0, requesting: 0, downloaded: 0, failed: 0 };
    for (const item of items.values()) {
      if (counts[item.status] !== undefined) counts[item.status] += 1;
    }
    return counts;
  }

  function isPausedHere() {
    return !monitoringActive || !DD.isTargetPage(location.href) ||
      !settings.enabled || !settings.autoDownload ||
      pausedSites.includes(location.origin);
  }

  function getState() {
    const counts = getCounts();
    return {
      pageUrl: location.href,
      pageOrigin: location.origin,
      pageTitle: document.title,
      targetPage: DD.isTargetPage(location.href),
      baselineReady,
      ignoredHistoryCount,
      settings: {
        enabled: settings.enabled,
        autoDownload: settings.autoDownload,
        categories: { ...settings.categories }
      },
      paused: isPausedHere(),
      counts,
      items: Array.from(items.values()).map((item) => ({
        id: item.id,
        filename: item.filename,
        kind: item.kind,
        ext: item.ext,
        status: item.status,
        error: item.error,
        discoveredAt: item.discoveredAt
      }))
    };
  }

  function emitState() {
    const counts = getCounts();
    sendBackground({
      type: 'dot:state-update',
      state: {
        count: counts.total,
        ready: counts.ready,
        downloading: counts.requesting,
        downloaded: counts.downloaded,
        failed: counts.failed,
        paused: isPausedHere(),
        baselineReady,
        ignoredHistoryCount,
        pageOrigin: location.origin,
        pageUrl: location.href
      }
    });
  }
})();
