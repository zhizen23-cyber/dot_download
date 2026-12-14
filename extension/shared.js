/* Dot Download — shared constants and helpers.
 * Loaded by the service worker, every content script, and the popup. */
(function (root) {
  'use strict';

  const CATEGORY_EXTENSIONS = {
    archive: [
      'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'tbz2',
      'xz', 'txz', 'zst', 'cab', 'iso'
    ],
    blend: ['blend'],
    html: ['html', 'htm']
  };

  const CATEGORY_LABELS = {
    archive: '压缩包',
    blend: 'BLEND',
    html: 'HTML'
  };

  const EXT_KIND = {};
  for (const [kind, exts] of Object.entries(CATEGORY_EXTENSIONS)) {
    for (const ext of exts) EXT_KIND[ext] = kind;
  }

  const HISTORY_LIMIT = 800;
  const TARGET_HOST = 'chatgpt.com';
  const TARGET_PATH_RE = /^\/dots(?:\/|$)/;

  function isTargetPage(url) {
    try {
      const parsed = new URL(String(url));
      return parsed.protocol === 'https:' &&
        parsed.hostname === TARGET_HOST &&
        TARGET_PATH_RE.test(parsed.pathname);
    } catch (error) {
      return false;
    }
  }

  function defaultSettings() {
    return mergeSettings({});
  }

  function mergeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const cats = source.categories && typeof source.categories === 'object'
      ? source.categories
      : {};
    return {
      enabled: source.enabled !== false,
      autoDownload: source.autoDownload !== false,
      categories: {
        archive: cats.archive !== false,
        blend: cats.blend !== false,
        html: cats.html !== false
      }
    };
  }

  function extOfName(name) {
    let value = String(name == null ? '' : name).trim();
    value = value.replace(/^["'`\u201c\u201d\u2018\u2019\s]+|["'`\u201c\u201d\u2018\u2019\s]+$/g, '');
    if (!value) return '';
    const path = value.split(/[?#]/)[0];
    const match = /\.([A-Za-z0-9]{1,12})$/.exec(path);
    return match ? match[1].toLowerCase() : '';
  }

  function kindOfName(name) {
    return EXT_KIND[extOfName(name)] || '';
  }

  function defaultExtForKind(kind) {
    if (kind === 'archive') return 'zip';
    if (kind === 'blend') return 'blend';
    if (kind === 'html') return 'html';
    return 'bin';
  }

  function basename(value) {
    let name = String(value == null ? '' : value).trim();
    name = name.replace(/^["'`\u201c\u201d\u2018\u2019\s]+|["'`\u201c\u201d\u2018\u2019\s]+$/g, '');
    name = name.split(/[\\/]/).pop() || '';
    return name.trim();
  }

  function sanitizeFilename(name, fallbackExt, fallbackStem) {
    const stemDefault = fallbackStem || 'dot-download';
    let value = String(name == null ? '' : name);
    value = basename(value);
    try {
      if (/%[0-9A-Fa-f]{2}/.test(value)) value = decodeURIComponent(value);
    } catch (error) {
      /* Keep the raw value when it is not valid percent-encoding. */
    }
    value = value
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[<>:"\\/|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '');

    const wantedExt = String(fallbackExt || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    let ext = extOfName(value) || '';
    if (wantedExt && (!ext || ext !== wantedExt)) {
      const hasOtherExt = Boolean(ext);
      if (!hasOtherExt) {
        value = `${value || stemDefault}.${wantedExt}`;
        ext = wantedExt;
      }
    }
    if (!ext) {
      ext = wantedExt || '';
      if (ext && !value) value = `${stemDefault}.${ext}`;
    }
    if (!value) value = stemDefault;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) {
      value = `_${value}`;
    }

    const maxLength = 220;
    if (value.length > maxLength) {
      const currentExt = extOfName(value);
      const stem = (currentExt
        ? value.slice(0, -(currentExt.length + 1))
        : value
      ).slice(0, currentExt ? maxLength - currentExt.length - 1 : maxLength).trim();
      value = `${stem || stemDefault}${currentExt ? `.${currentExt}` : ''}`;
    }
    return value;
  }

  function canonicalUrl(url) {
    try {
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'blob:') parsed.hash = '';
      return parsed.href;
    } catch (error) {
      return String(url || '');
    }
  }

  function historyKey(url, filename) {
    return `${String(filename || '').toLowerCase()}\u0000${canonicalUrl(url)}`;
  }

  root.DotDownload = Object.freeze({
    CATEGORY_EXTENSIONS,
    CATEGORY_LABELS,
    EXT_KIND,
    HISTORY_LIMIT,
    TARGET_HOST,
    isTargetPage,
    defaultSettings,
    mergeSettings,
    extOfName,
    kindOfName,
    defaultExtForKind,
    basename,
    sanitizeFilename,
    canonicalUrl,
    historyKey
  });
})(globalThis);
