/* Dot Download — popup controller. */
(function () {
  'use strict';

  const DD = globalThis.DotDownload;
  if (!DD) return;

  const dom = {};
  let tab = null;
  let origin = '';
  let settings = DD.defaultSettings();
  let pausedSites = [];
  let contentState = null;
  let contentError = '';
  let lastListSignature = '';
  let pollTimer = null;
  let rescanBusy = false;
  let manualPendingId = null;
  let injectionAttempted = false;
  let toastTimer = null;

  init();

  async function init() {
    cacheDom();
    bindEvents();
    await loadStoredSettings();
    await loadActiveTab();
    render();

    if (isSupportedPage()) {
      await refreshContent({ inject: true, forceInjection: false });
      startPolling();
    }
  }

  function cacheDom() {
    dom.enabled = document.getElementById('enabled');
    dom.autoDownload = document.getElementById('auto-download');
    dom.siteAuto = document.getElementById('site-auto');
    dom.siteToggleWrap = document.getElementById('site-toggle-wrap');
    dom.categoryInputs = Array.from(document.querySelectorAll('.chip input[data-kind]'));
    dom.statusDot = document.getElementById('status-dot');
    dom.statusTitle = document.getElementById('status-title');
    dom.statusSub = document.getElementById('status-sub');
    dom.rescan = document.getElementById('rescan');
    dom.statTotal = document.getElementById('stat-total');
    dom.statDownloaded = document.getElementById('stat-downloaded');
    dom.filesCount = document.getElementById('files-count');
    dom.fileList = document.getElementById('file-list');
    dom.emptyState = document.getElementById('empty-state');
    dom.emptyTitle = document.getElementById('empty-title');
    dom.emptyHint = document.getElementById('empty-hint');
    dom.openFolder = document.getElementById('open-folder');
    dom.toast = document.getElementById('toast');
  }

  function bindEvents() {
    dom.enabled.addEventListener('change', (event) => {
      settings = DD.mergeSettings({ ...settings, enabled: event.target.checked });
      saveSettings();
      render();
      if (settings.enabled && contentState) {
        sendToTab({ type: 'dot:rescan' }, 5000).catch(() => {});
      }
    });

    dom.autoDownload.addEventListener('change', (event) => {
      settings = DD.mergeSettings({ ...settings, autoDownload: event.target.checked });
      saveSettings();
      render();
      if (settings.autoDownload && contentState) {
        sendToTab({ type: 'dot:rescan' }, 5000).catch(() => {});
      }
    });

    dom.siteAuto.addEventListener('change', () => {
      updateSiteAuto(dom.siteAuto.checked).catch(() => {
        showToast('设置保存失败', 'error');
        render();
      });
    });

    for (const input of dom.categoryInputs) {
      input.addEventListener('change', () => {
        const kind = input.dataset.kind;
        if (!kind) return;
        const categories = { ...settings.categories, [kind]: input.checked };
        settings = DD.mergeSettings({ ...settings, categories });
        saveSettings();
        render();
        if (input.checked && contentState) {
          sendToTab({ type: 'dot:rescan' }, 5000).catch(() => {});
        }
      });
    }

    dom.rescan.addEventListener('click', handleRescan);
    dom.openFolder.addEventListener('click', openDownloadFolder);

    dom.fileList.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest('button[data-download-id]');
      if (!button) return;
      handleDownloadClick(button.getAttribute('data-download-id'));
    });

    chrome.storage.onChanged.addListener(handleStorageChange);
  }

  async function loadStoredSettings() {
    try {
      const stored = await chrome.storage.local.get(['settings', 'pausedSites']);
      settings = DD.mergeSettings(stored.settings);
      pausedSites = Array.isArray(stored.pausedSites) ? stored.pausedSites : [];
    } catch (error) {
      settings = DD.defaultSettings();
      pausedSites = [];
    }
  }

  async function loadActiveTab() {
    try {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tab = tabs && tabs[0] ? tabs[0] : null;
      origin = tab && tab.url ? safeOrigin(tab.url) : '';
    } catch (error) {
      tab = null;
      origin = '';
    }
  }

  function isSupportedPage() {
    return Boolean(tab && typeof tab.url === 'string' && DD.isTargetPage(tab.url));
  }

  function render() {
    renderControls();
    renderStatus();
    renderFiles();
  }

  function renderControls() {
    dom.enabled.checked = settings.enabled;
    dom.autoDownload.checked = settings.autoDownload;

    const hasOrigin = isSupportedPage() && Boolean(origin);
    dom.siteAuto.checked = hasOrigin ? !pausedSites.includes(origin) : false;
    dom.siteAuto.disabled = !hasOrigin;
    dom.siteToggleWrap.classList.toggle('disabled', !hasOrigin);

    for (const input of dom.categoryInputs) {
      input.checked = settings.categories[input.dataset.kind] !== false;
    }
  }

  function renderStatus() {
    const supported = isSupportedPage();
    const hasContent = Boolean(contentState);
    const counts = contentState && contentState.counts ? contentState.counts : {};
    const total = Number(counts.total) || 0;
    const downloaded = Number(counts.downloaded) || 0;
    const ignoredHistory = Number(contentState && contentState.ignoredHistoryCount) || 0;
    const baselineReady = hasContent && contentState.baselineReady !== false;
    const host = hostLabel();

    dom.statTotal.textContent = hasContent ? String(total) : '—';
    dom.statDownloaded.textContent = hasContent ? String(downloaded) : '—';
    dom.filesCount.textContent = hasContent ? String(total) : '0';

    let tone = 'loading';
    let title = '正在连接页面…';
    let subtitle = '正在读取 ChatGPT Dots 页面';

    if (!tab) {
      tone = 'error';
      title = '没有活动页面';
      subtitle = '打开 ChatGPT Dots 页面后再试';
    } else if (!supported) {
      tone = 'error';
      title = '当前页面不在监控范围';
      subtitle = '只监控 https://chatgpt.com/dots/ 页面';
    } else if (!hasContent) {
      tone = contentError ? 'error' : 'loading';
      title = contentError ? '尚未连接页面' : '正在连接页面…';
      subtitle = contentError || '正在读取 ChatGPT Dots 页面';
    } else if (!settings.enabled) {
      tone = 'paused';
      title = '监测已暂停';
      subtitle = `${host} · 开启上方开关后继续监测`;
    } else if (pausedSites.includes(origin)) {
      tone = 'paused';
      title = '此网站自动下载已暂停';
      subtitle = `${host} · 仍可手动下载文件`;
    } else if (!baselineReady) {
      tone = 'loading';
      title = '正在识别历史文件…';
      subtitle = '打开页面时已有的文件不会被下载';
    } else if (!settings.autoDownload) {
      tone = 'warning';
      title = '正在监控 · 仅手动下载';
      subtitle = ignoredHistory > 0
        ? `${host} · 已跳过 ${ignoredHistory} 个历史文件`
        : `${host} · 新文件会出现在下方列表`;
    } else if (total > 0) {
      tone = 'active';
      title = '正在监控最新更新';
      subtitle = ignoredHistory > 0
        ? `${host} · 新增 ${total} 个文件 · 已跳过 ${ignoredHistory} 个历史文件`
        : `${host} · 新增 ${total} 个文件`;
    } else {
      tone = 'active';
      title = '正在监控新文件';
      subtitle = ignoredHistory > 0
        ? `${host} · 已跳过 ${ignoredHistory} 个历史文件，等待更新`
        : `${host} · 等待新文件出现`;
    }

    dom.statusDot.className = `status-dot is-${tone}`;
    dom.statusTitle.textContent = title;
    dom.statusSub.textContent = subtitle;
    dom.rescan.disabled = !supported || rescanBusy;
  }

  function renderFiles() {
    const items = contentState && Array.isArray(contentState.items)
      ? contentState.items.slice().sort((left, right) => (Number(right.discoveredAt) || 0) - (Number(left.discoveredAt) || 0))
      : [];

    const signature = JSON.stringify({
      pending: manualPendingId,
      items: items.map((item) => [item.id, item.filename, item.status, item.error])
    });

    if (signature !== lastListSignature) {
      lastListSignature = signature;
      dom.fileList.replaceChildren();
      for (const item of items) {
        dom.fileList.appendChild(buildFileRow(item));
      }
    }

    updateEmptyState(items);
  }

  function buildFileRow(item) {
    const row = document.createElement('li');
    row.className = 'file-row';
    row.title = item.error ? `${item.filename}\n${item.error}` : item.filename;

    const icon = document.createElement('div');
    icon.className = `file-icon kind-${item.kind || 'archive'}`;
    icon.textContent = extensionLabel(item);
    icon.setAttribute('aria-hidden', 'true');

    const main = document.createElement('div');
    main.className = 'file-main';

    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = item.filename || '未命名文件';

    const meta = document.createElement('div');
    meta.className = 'file-meta';

    const kindTag = document.createElement('span');
    kindTag.className = 'kind-tag';
    kindTag.textContent = DD.CATEGORY_LABELS[item.kind] || '文件';

    const separator = document.createElement('span');
    separator.className = 'meta-sep';
    separator.setAttribute('aria-hidden', 'true');

    const status = document.createElement('span');
    const statusKind = ['ready', 'requesting', 'downloaded', 'failed'].includes(item.status)
      ? item.status
      : 'ready';
    status.className = `file-status status-${statusKind}`;
    status.textContent = statusLabel(statusKind);

    meta.append(kindTag, separator, status);
    main.append(name, meta);

    if (item.status === 'failed' && item.error) {
      const errorLine = document.createElement('p');
      errorLine.className = 'error-text';
      errorLine.textContent = item.error;
      main.appendChild(errorLine);
    }

    const action = document.createElement('button');
    action.type = 'button';
    action.setAttribute('data-download-id', item.id);

    const isPending = manualPendingId === item.id || item.status === 'requesting';
    if (isPending) {
      action.className = 'file-action ghost';
      action.textContent = '下载中';
      action.disabled = true;
    } else if (item.status === 'downloaded') {
      action.className = 'file-action ghost';
      action.textContent = '重新下载';
      action.title = '再次下载同一文件，浏览器会自动生成副本';
    } else if (item.status === 'failed') {
      action.className = 'file-action retry';
      action.textContent = '重试';
    } else {
      action.className = 'file-action primary';
      action.textContent = '下载';
    }
    action.setAttribute('aria-label', `${action.textContent} ${item.filename || ''}`.trim());

    row.append(icon, main, action);
    return row;
  }

  function updateEmptyState(items) {
    const hasItems = items.length > 0;
    dom.fileList.hidden = !hasItems;
    dom.emptyState.hidden = hasItems;
    if (hasItems) return;

    const ignoredHistory = Number(contentState && contentState.ignoredHistoryCount) || 0;
    const baselineReady = contentState && contentState.baselineReady !== false;

    let title = '正在监控新文件';
    let hint = ignoredHistory > 0
      ? `已跳过 ${ignoredHistory} 个历史文件。新文件出现后会自动下载。`
      : '保持页面打开，新文件出现后会自动下载。';

    if (!tab) {
      title = '没有活动页面';
      hint = '打开 ChatGPT Dots 页面后再点击扩展图标。';
    } else if (!isSupportedPage()) {
      title = '当前页面不在监控范围';
      hint = '本扩展只监控 https://chatgpt.com/dots/ 页面。';
    } else if (!contentState) {
      if (contentError) {
        title = '尚未连接页面';
        hint = contentError;
      } else {
        title = '正在读取页面…';
        hint = '正在连接内容脚本，请稍候。';
      }
    } else if (!settings.enabled) {
      title = '监测已暂停';
      hint = '打开右上角开关后会继续监控新文件。';
    } else if (pausedSites.includes(origin)) {
      title = '此网站自动下载已暂停';
      hint = '新文件仍会显示在这里，你可以手动下载。';
    } else if (!baselineReady) {
      title = '正在识别历史文件…';
      hint = '监控开始后，只下载新出现的文件；打开页面时已有的内容不会下载。';
    } else if (!settings.autoDownload) {
      title = '自动下载已关闭';
      hint = ignoredHistory > 0
        ? `已跳过 ${ignoredHistory} 个历史文件；新文件需要手动点击下载。`
        : '新文件会显示在这里，需要手动点击下载。';
    }

    dom.emptyTitle.textContent = title;
    dom.emptyHint.textContent = hint;
  }

  function extensionLabel(item) {
    const ext = String(item.ext || (item.filename || '').split('.').pop() || '').toUpperCase();
    if (!ext) return 'FILE';
    if (ext === 'HTM') return 'HTML';
    if (ext.length > 5) return ext.slice(0, 5);
    if (ext === 'BLEND') return 'BLEND';
    return ext;
  }

  function statusLabel(status) {
    if (status === 'requesting') return '下载中';
    if (status === 'downloaded') return '已下载';
    if (status === 'failed') return '失败';
    return '待下载';
  }

  async function updateSiteAuto(enabled) {
    if (!origin) {
      render();
      return;
    }
    if (enabled) {
      pausedSites = pausedSites.filter((site) => site !== origin);
    } else {
      pausedSites = Array.from(new Set([...pausedSites, origin]));
    }

    await chrome.storage.local.set({ pausedSites });
    render();
    showToast(enabled ? `已恢复 ${hostLabel()} 的自动下载` : `已暂停 ${hostLabel()} 的自动下载`);
  }

  function saveSettings() {
    chrome.storage.local.set({ settings }).catch(() => {
      showToast('设置保存失败', 'error');
    });
  }

  async function handleRescan() {
    if (rescanBusy) return;
    if (!isSupportedPage()) {
      showToast('当前页面无法监测', 'error');
      return;
    }

    rescanBusy = true;
    dom.rescan.classList.add('loading');
    dom.rescan.disabled = true;

    try {
      await refreshContent({ inject: true, forceInjection: true });
      if (!contentState) {
        showToast('扫描失败，请刷新页面后重试', 'error');
        return;
      }

      const response = await sendToTab({ type: 'dot:rescan' }, 5000);
      if (response && response.ok && response.state) {
        contentState = response.state;
        contentError = '';
        lastListSignature = '';
        render();
        showToast('已重新扫描当前页面');
      } else {
        showToast('扫描未完成，请重试', 'error');
      }
    } catch (error) {
      showToast(friendlyError(error), 'error');
    } finally {
      rescanBusy = false;
      dom.rescan.classList.remove('loading');
      dom.rescan.disabled = !isSupportedPage();
      render();
    }
  }

  async function handleDownloadClick(id) {
    if (!contentState || !id || manualPendingId) return;
    const item = contentState.items.find((candidate) => candidate.id === id);
    if (!item) return;

    manualPendingId = id;
    lastListSignature = '';
    renderFiles();

    try {
      const response = await sendToTab({ type: 'dot:download-item', id }, 60000);
      if (response && response.state) {
        contentState = response.state;
        contentError = '';
      }

      if (response && response.ok) {
        if (response.code === 'duplicate') {
          showToast('该文件已经下载过');
        } else if (response.code === 'page-saved') {
          showToast('已保存到下载目录');
        } else {
          showToast(`已开始下载 ${shorten(item.filename, 34)}`);
        }
      } else if (response && response.code === 'busy') {
        showToast('文件正在下载中');
      } else {
        showToast(response && response.message || '下载失败', 'error');
      }
    } catch (error) {
      showToast(friendlyError(error), 'error');
      refreshContent().catch(() => {});
    } finally {
      manualPendingId = null;
      lastListSignature = '';
      render();
    }
  }

  async function refreshContent(options) {
    options = options || {};
    if (!isSupportedPage()) {
      contentState = null;
      contentError = '';
      render();
      return;
    }

    let firstError = null;
    try {
      const response = await sendToTab({ type: 'dot:get-state' }, 4000);
      if (response && response.ok && response.state) {
        contentState = response.state;
        contentError = '';
        render();
        return;
      }
      firstError = new Error('内容脚本没有返回状态');
    } catch (error) {
      firstError = error;
    }

    if (options.inject && (!injectionAttempted || options.forceInjection)) {
      injectionAttempted = true;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['shared.js', 'content.js']
        });
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await delay(200);
          try {
            const response = await sendToTab({ type: 'dot:get-state' }, 3000);
            if (response && response.ok && response.state) {
              contentState = response.state;
              contentError = '';
              render();
              return;
            }
          } catch (error) {
            firstError = error;
          }
        }
      } catch (error) {
        firstError = error;
      }
    }

    contentState = null;
    contentError = friendlyError(firstError);
    lastListSignature = '';
    render();
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (!document.hidden) refreshContent().catch(() => {});
    }, 1200);
  }

  function handleStorageChange(changes, area) {
    if (area !== 'local') return;
    if (changes.settings) {
      settings = DD.mergeSettings(changes.settings.newValue);
      render();
    }
    if (changes.pausedSites) {
      pausedSites = Array.isArray(changes.pausedSites.newValue) ? changes.pausedSites.newValue : [];
      render();
    }
  }

  function openDownloadFolder() {
    try {
      chrome.downloads.showDefaultFolder();
      showToast('已打开下载文件夹');
    } catch (error) {
      showToast('无法打开下载文件夹', 'error');
    }
  }

  function sendToTab(message, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!tab) {
        reject(new Error('没有活动页面'));
        return;
      }

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('页面响应超时'));
      }, timeoutMs || 4000);

      try {
        chrome.tabs.sendMessage(tab.id, message, (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const error = chrome.runtime.lastError;
          if (error) {
            reject(new Error(error.message));
          } else {
            resolve(response);
          }
        });
      } catch (error) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function friendlyError(error) {
    const raw = error && error.message ? error.message : String(error || '');
    if (/No tab with id|Invalid tab ID|tab.*closed/i.test(raw)) return '页面已经关闭';
    if (/Cannot access|Missing host permission|manifest must request permission|cannot be scripted/i.test(raw)) {
      return '无法在此页面注入监控脚本，请刷新 ChatGPT Dots 页面后重试';
    }
    if (/Could not establish connection|Receiving end does not exist|message port closed|The message port closed/i.test(raw)) {
      return '页面尚未加载监测脚本，请点右上角扫描或刷新页面';
    }
    if (/timeout|超时/i.test(raw)) return '页面响应超时，请重试';
    return raw || '操作失败';
  }

  function safeOrigin(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
    } catch (error) {
      return '';
    }
  }

  function hostLabel() {
    if (!tab || !tab.url) return '此页面';
    try {
      return new URL(tab.url).host || '此页面';
    } catch (error) {
      return '此页面';
    }
  }

  function shorten(value, maxLength) {
    const text = String(value || '');
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
  }

  function showToast(message, kind) {
    if (!dom.toast) return;
    clearTimeout(toastTimer);
    dom.toast.textContent = message;
    dom.toast.className = `toast show${kind === 'error' ? ' error' : ''}`;
    toastTimer = setTimeout(() => {
      dom.toast.className = 'toast';
    }, 2400);
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
