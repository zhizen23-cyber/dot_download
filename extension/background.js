/* Dot Download — service worker.
 * Central policy, dedupe, chrome.downloads calls and toolbar badge. */
'use strict';

importScripts('shared.js');

const DD = globalThis.DotDownload;
const BADGE_ACTIVE_COLOR = [11, 143, 106, 255];
const BADGE_PAUSED_COLOR = [138, 148, 166, 255];

let historyQueue = Promise.resolve();
let badgeQueue = Promise.resolve();
const tabStates = new Map();

chrome.runtime.onInstalled.addListener(() => {
  initializeStorage().catch(() => {});
});

initializeStorage().catch(() => {});

async function initializeStorage() {
  const stored = await chrome.storage.local.get(['settings', 'pausedSites', 'downloadHistory']);
  const patch = {};
  if (!stored.settings) patch.settings = DD.defaultSettings();
  if (!Array.isArray(stored.pausedSites)) patch.pausedSites = [];
  if (!stored.downloadHistory || typeof stored.downloadHistory !== 'object') {
    patch.downloadHistory = {};
  }
  if (Object.keys(patch).length) {
    await chrome.storage.local.set(patch);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('dot:')) {
    return false;
  }

  handleMessage(message, sender)
    .then((result) => sendResponse(result || { ok: false, code: 'empty' }))
    .catch((error) => {
      sendResponse({
        ok: false,
        code: 'error',
        message: errorText(error)
      });
    });

  return true;
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'dot:state-update':
      return handleStateUpdate(message, sender);
    case 'dot:check-history':
      return handleCheckHistory(message, sender);
    case 'dot:request-download':
      return handleDownloadRequest(message, sender);
    case 'dot:record-page-download':
      return handleRecordPageDownload(message, sender);
    default:
      return { ok: false, code: 'unknown-type' };
  }
}

function handleStateUpdate(message, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (!Number.isInteger(tabId)) return { ok: true };

  const state = message.state && typeof message.state === 'object' ? message.state : {};
  const count = Math.max(0, Math.min(9999, Number(state.count) || 0));
  const paused = state.paused === true;
  tabStates.set(tabId, { count, paused });
  updateBadge(tabId, count, paused);
  return { ok: true };
}

async function handleCheckHistory(message, sender) {
  const keys = Array.isArray(message.keys) ? message.keys.slice(0, 600) : [];
  const validKeys = keys.filter((key) => typeof key === 'string' && key.length > 0 && key.length < 40000);
  if (!validKeys.length) return { ok: true, downloaded: {} };

  const stored = await chrome.storage.local.get('downloadHistory');
  const history = isPlainObject(stored.downloadHistory) ? stored.downloadHistory : {};
  const downloaded = {};

  for (const key of validKeys) {
    const record = history[key];
    if (record && typeof record === 'object') {
      downloaded[key] = {
        filename: String(record.filename || ''),
        downloadId: typeof record.downloadId === 'number' ? record.downloadId : null,
        downloadedAt: Number(record.downloadedAt) || 0
      };
    }
  }

  return { ok: true, downloaded };
}

async function handleDownloadRequest(message, sender) {
  const item = validateItem(message.item, false);
  if (!item) {
    return { ok: false, code: 'invalid', message: '文件名或下载地址无效' };
  }

  const pageUrl = senderPageUrl(sender);
  if (!pageUrl) {
    return { ok: false, code: 'invalid-page', message: '无法确认来源页面' };
  }
  if (!DD.isTargetPage(pageUrl)) {
    return { ok: false, code: 'outside-target', message: '当前页面不在监控范围' };
  }
  const pageOrigin = safeOrigin(pageUrl);

  const stored = await chrome.storage.local.get(['settings', 'pausedSites']);
  const settings = DD.mergeSettings(stored.settings);
  const pausedSites = Array.isArray(stored.pausedSites) ? stored.pausedSites : [];
  const force = message.force === true;

  if (!force) {
    if (!settings.enabled) return { ok: false, code: 'disabled' };
    if (!settings.autoDownload) return { ok: false, code: 'manual' };
    if (!settings.categories[item.kind]) return { ok: false, code: 'category' };
    if (pausedSites.includes(pageOrigin)) return { ok: false, code: 'site-paused' };
  }

  return withHistory(async (history) => {
    const key = DD.historyKey(item.url, item.filename);
    if (!force && history[key]) {
      return {
        ok: false,
        code: 'duplicate',
        existing: publicRecord(history[key])
      };
    }

    let downloadId;
    try {
      downloadId = await startDownload({
        url: item.url,
        filename: item.filename,
        conflictAction: 'uniquify',
        saveAs: false
      });
    } catch (error) {
      return {
        ok: false,
        code: 'download-failed',
        message: errorText(error)
      };
    }

    if (typeof downloadId !== 'number') {
      return {
        ok: false,
        code: 'download-failed',
        message: '浏览器未返回下载任务'
      };
    }

    history[key] = {
      filename: item.filename,
      url: item.url,
      kind: item.kind,
      pageOrigin,
      pageUrl,
      downloadId,
      downloadedAt: Date.now(),
      source: 'chrome.downloads'
    };

    return {
      ok: true,
      code: 'started',
      downloadId,
      key,
      filename: item.filename,
      kind: item.kind
    };
  });
}

async function handleRecordPageDownload(message, sender) {
  const item = validateItem(message.item, true);
  if (!item) return { ok: false, code: 'invalid' };
  const pageUrl = senderPageUrl(sender);
  if (!pageUrl) return { ok: false, code: 'invalid-page' };
  if (!DD.isTargetPage(pageUrl)) {
    return { ok: false, code: 'outside-target' };
  }

  const force = message.force === true;
  const pageOrigin = safeOrigin(pageUrl);

  return withHistory(async (history) => {
    const key = DD.historyKey(item.url, item.filename);
    if (!force && history[key]) {
      return { ok: false, code: 'duplicate', existing: publicRecord(history[key]) };
    }
    history[key] = {
      filename: item.filename,
      url: item.url,
      kind: item.kind,
      pageOrigin,
      pageUrl,
      downloadId: null,
      downloadedAt: Date.now(),
      source: 'page'
    };
    return { ok: true, key, filename: item.filename };
  });
}

function validateItem(raw, allowBlob) {
  if (!raw || typeof raw !== 'object') return null;

  const rawUrl = String(raw.url || '').trim();
  if (!rawUrl || rawUrl.length > 32768) return null;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    if (!allowBlob || parsed.protocol !== 'blob:') return null;
  }

  const rawName = String(raw.filename || '').trim();
  if (!rawName) return null;

  const fallbackExt = DD.extOfName(rawName) || DD.defaultExtForKind(raw.kind);
  const filename = DD.sanitizeFilename(rawName, fallbackExt, 'dot-download');
  const kind = DD.kindOfName(filename);
  if (!kind) return null;

  return {
    url: parsed.href,
    filename,
    kind
  };
}

function senderPageUrl(sender) {
  const candidates = [];
  if (sender && sender.tab && sender.tab.url) candidates.push(sender.tab.url);
  if (sender && sender.url) candidates.push(sender.url);

  for (const value of candidates) {
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch (error) {
      /* Try the next candidate. */
    }
  }
  return '';
}

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch (error) {
    return '';
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function publicRecord(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    filename: String(record.filename || ''),
    downloadId: typeof record.downloadId === 'number' ? record.downloadId : null,
    downloadedAt: Number(record.downloadedAt) || 0
  };
}

function withHistory(task) {
  const run = historyQueue.then(async () => {
    const stored = await chrome.storage.local.get('downloadHistory');
    const history = isPlainObject(stored.downloadHistory) ? stored.downloadHistory : {};
    const result = await task(history);
    pruneHistory(history);
    await chrome.storage.local.set({ downloadHistory: history });
    return result;
  });

  historyQueue = run.catch(() => {});
  return run;
}

function pruneHistory(history) {
  const entries = Object.entries(history)
    .filter(([, record]) => record && typeof record === 'object')
    .sort((left, right) => (Number(right[1].downloadedAt) || 0) - (Number(left[1].downloadedAt) || 0));
  for (const [key] of entries.slice(DD.HISTORY_LIMIT)) {
    delete history[key];
  }
}

function startDownload(options) {
  return new Promise((resolve, reject) => {
    try {
      chrome.downloads.download(options, (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
        } else {
          resolve(downloadId);
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

function errorText(error) {
  let value = error && (error.message || error.toString()) ? (error.message || error.toString()) : String(error || '');
  value = value.replace(/^Error:\s*/i, '').trim();
  return (value || '下载失败').slice(0, 200);
}

function updateBadge(tabId, count, paused) {
  badgeQueue = badgeQueue.then(async () => {
    try {
      await chrome.action.setBadgeText({
        tabId,
        text: count > 0 ? (count > 99 ? '99+' : String(count)) : ''
      });
      if (count > 0) {
        await chrome.action.setBadgeBackgroundColor({
          tabId,
          color: paused ? BADGE_PAUSED_COLOR : BADGE_ACTIVE_COLOR
        });
      }
    } catch (error) {
      /* The tab may have been closed between the message and this update. */
    }
  }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') return;
  tabStates.delete(tabId);
  updateBadge(tabId, 0, false);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStates.delete(tabId);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || delta.state.current !== 'interrupted') return;
  withHistory(async (history) => {
    for (const [key, record] of Object.entries(history)) {
      if (record && typeof record === 'object' && record.downloadId === delta.id) {
        delete history[key];
      }
    }
  }).catch(() => {});
});
