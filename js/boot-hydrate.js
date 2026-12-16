'use strict';

(function () {
  var MOBILE_CSS = [
    './css/mobile-shell.css',
    './css/mobile-preferences.css',
    './css/pdf-mobile-controls.css',
    './css/mobile-polish.css'
  ];
  var DESKTOP_ONLY_CSS = [
    './css/desktop-settings.css',
    './css/desktop-settings-page.css',
    './css/desktop-popovers.css'
  ];

  function syncDesktopOnlyStylesheets(isMobile) {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    for (var i = 0; i < DESKTOP_ONLY_CSS.length; i++) {
      var links = document.querySelectorAll('link[rel="stylesheet"][href="' + DESKTOP_ONLY_CSS[i] + '"]');
      for (var j = 0; j < links.length; j++) {
        links[j].disabled = Boolean(isMobile);
      }
    }
  }

  function ensureMobileStylesheets() {
    var head = document.head || document.documentElement;
    if (!head || typeof document.createElement !== 'function') return;
    var anchor = document.querySelector && document.querySelector('link[rel="stylesheet"][href="./css/sync-v3.css"]');
    var insertAfter = anchor;
    for (var i = 0; i < MOBILE_CSS.length; i++) {
      var href = MOBILE_CSS[i];
      var existing = document.querySelector && document.querySelector('link[data-linden-mobile-css="' + href + '"]');
      if (existing) {
        if (insertAfter && insertAfter.parentNode === head && existing !== insertAfter.nextSibling) {
          head.insertBefore(existing, insertAfter.nextSibling);
        }
        insertAfter = existing;
        continue;
      }
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.setAttribute('data-linden-mobile-css', href);
      if (insertAfter && insertAfter.parentNode === head) {
        head.insertBefore(link, insertAfter.nextSibling);
        insertAfter = link;
      } else {
        head.appendChild(link);
      }
    }
  }

  function syncMobileViewportCss() {
    var mobile = isMobileEnvironment();
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
      document.documentElement.classList.toggle('is-mobile-viewport', mobile);
    }
    syncDesktopOnlyStylesheets(mobile);
    if (mobile) ensureMobileStylesheets();
  }

  if (typeof window !== 'undefined') {
    window.__LINDEN_SYNC_MOBILE_CSS__ = syncMobileViewportCss;
  }

  function isAndroidEnvironment() {
    return (typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent || '')) ||
      window.__TAURI_PLATFORM__ === 'android' || Boolean(window.__TAURI_INTERNALS__?.plugins?.linden);
  }

  function isMobileEnvironment() {
    return Boolean(
      isAndroidEnvironment() ||
      (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < 768)
    );
  }

  try {
    var themeMode = localStorage.getItem('linden_leaf_theme_mode') || 'system';
    var savedTheme = localStorage.getItem('linden_leaf_theme');
    var isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var validSavedTheme = ['light', 'dark', 'black', 'sepia', 'green', 'eink'].includes(savedTheme);
    var activeTheme = validSavedTheme && (themeMode === 'manual' || !isAndroidEnvironment()) ? savedTheme : (isDark ? 'black' : 'light');
    document.documentElement.setAttribute('data-theme', activeTheme);
    var bg = '#FAF9F5';
    if (activeTheme === 'black') bg = '#000000';
    else if (activeTheme === 'dark') bg = '#1f1f1d';
    else if (activeTheme === 'sepia') bg = '#f5eedc';
    else if (activeTheme === 'green') bg = '#eef7ee';
    else if (activeTheme === 'eink') bg = '#ffffff';
    document.documentElement.style.backgroundColor = bg;
    if (document.body) document.body.style.backgroundColor = bg;
    document.documentElement.setAttribute('data-shelf-view', 'grid');

    var rawLoc = localStorage.getItem('linden_locale');
    var hasInit = localStorage.getItem('linden_user_initialized') === 'true';
    var resolvedLocale = 'zh-CN';
    if (rawLoc) {
      var normLoc = String(rawLoc).trim().toLowerCase().replace(/_/g, '-');
      if (normLoc === 'en' || normLoc.indexOf('en-') === 0) resolvedLocale = 'en';
      else if (normLoc === 'zh' || normLoc.indexOf('zh-') === 0) resolvedLocale = 'zh-CN';
    } else if (!hasInit) {
      var navLang = (navigator.language || (navigator.languages && navigator.languages[0]) || '').toLowerCase();
      resolvedLocale = navLang && navLang.indexOf('zh') !== 0 ? 'en' : 'zh-CN';
    }
    document.documentElement.lang = resolvedLocale;
    document.documentElement.dataset.locale = resolvedLocale;
    document.title = resolvedLocale === 'en'
      ? 'Linden Leaf - Modern Universal E-Book Reader'
      : 'Linden Leaf - 现代化全格式电子书阅读器';

    var hasBaseSheets = Boolean(document.querySelector && document.querySelector('link[rel="stylesheet"][href="./css/sync-v3.css"]'));
    if (isMobileEnvironment()) {
      document.documentElement.classList.add('is-mobile-viewport');
      if (hasBaseSheets) syncMobileViewportCss();
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', syncMobileViewportCss, { passive: true });
    }

    if (window.location) {
      var searchStr = window.location.search || '';
      if (!searchStr && window.location.hash && window.location.hash.indexOf('?') !== -1) {
        searchStr = window.location.hash.substring(window.location.hash.indexOf('?'));
      }
      if (searchStr) {
        var params = new URLSearchParams(searchStr);
        if (params.get('windowMode') === 'reader') {
          document.documentElement.classList.add('satellite-reader-window');
        }
      }
    }
  } catch (e) {}

  document.addEventListener('DOMContentLoaded', function () {
    var retryBtn = document.getElementById('startup-retry');
    if (retryBtn) {
      retryBtn.addEventListener('click', function () {
        location.reload();
      });
    }
  }, { once: true });

  // ES2024 Polyfills for PDF.js v5 compatibility on older WebViews
  if (typeof Response !== 'undefined' && typeof Response.prototype.bytes !== 'function') {
    Response.prototype.bytes = async function () {
      var buffer = await this.arrayBuffer();
      return new Uint8Array(buffer);
    };
  }
  if (typeof Uint8Array.prototype.toHex !== 'function') {
    Uint8Array.prototype.toHex = function () {
      var hex = '';
      for (var i = 0; i < this.length; i++) {
        hex += this[i].toString(16).padStart(2, '0');
      }
      return hex;
    };
  }
  if (typeof Uint8Array.prototype.toBase64 !== 'function') {
    Uint8Array.prototype.toBase64 = function () {
      var binary = '';
      var len = this.byteLength;
      for (var i = 0; i < len; i++) {
        binary += String.fromCharCode(this[i]);
      }
      return btoa(binary);
    };
  }
  if (typeof Uint8Array.fromBase64 !== 'function') {
    Uint8Array.fromBase64 = function (base64) {
      var binary = atob(base64);
      var len = binary.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    };
  }
  if (typeof Map.prototype.getOrInsertComputed !== 'function') {
    Map.prototype.getOrInsertComputed = function (key, callbackFunction) {
      if (this.has(key)) return this.get(key);
      var value = callbackFunction(key);
      this.set(key, value);
      return value;
    };
  }
  if (typeof Map.prototype.getOrInsert !== 'function') {
    Map.prototype.getOrInsert = function (key, defaultValue) {
      if (this.has(key)) return this.get(key);
      this.set(key, defaultValue);
      return defaultValue;
    };
  }
  if (typeof Set.prototype.intersection !== 'function') {
    Set.prototype.intersection = function (other) {
      var result = new Set();
      for (var elem of this) {
        if (other && typeof other.has === 'function' ? other.has(elem) : false) {
          result.add(elem);
        }
      }
      return result;
    };
  }
  if (typeof Set.prototype.union !== 'function') {
    Set.prototype.union = function (other) {
      var result = new Set(this);
      if (other && typeof other[Symbol.iterator] === 'function') {
        for (var elem of other) {
          result.add(elem);
        }
      }
      return result;
    };
  }
  if (typeof Set.prototype.difference !== 'function') {
    Set.prototype.difference = function (other) {
      var result = new Set(this);
      if (other && typeof other.has === 'function') {
        for (var elem of this) {
          if (other.has(elem)) result.delete(elem);
        }
      }
      return result;
    };
  }
  if (typeof Promise.try !== 'function') {
    Promise.try = function (fn) {
      var args = Array.prototype.slice.call(arguments, 1);
      return new Promise(function (resolve) {
        resolve(fn.apply(null, args));
      });
    };
  }
  if (typeof Promise.withResolvers !== 'function') {
    Promise.withResolvers = function () {
      var resolve, reject;
      var promise = new Promise(function (res, rej) {
        resolve = res;
        reject = rej;
      });
      return { promise: promise, resolve: resolve, reject: reject };
    };
  }
  if (typeof Object.groupBy !== 'function') {
    Object.groupBy = function (items, callback) {
      var result = Object.create(null);
      var i = 0;
      for (var idx = 0; idx < items.length; idx++) {
        var item = items[idx];
        var key = callback(item, i++);
        if (key in result) {
          result[key].push(item);
        } else {
          result[key] = [item];
        }
      }
      return result;
    };
  }
  if (typeof Map.groupBy !== 'function') {
    Map.groupBy = function (items, callback) {
      if (items == null) throw new TypeError('Map.groupBy requires an iterable');
      if (typeof callback !== 'function') throw new TypeError('Map.groupBy callback must be a function');
      var result = new Map();
      var i = 0;
      for (var item of items) {
        var key = callback(item, i++);
        var group = result.get(key);
        if (group) {
          group.push(item);
        } else {
          result.set(key, [item]);
        }
      }
      return result;
    };
  }
  // Pre-module WebView capability & syntax-baseline gate (pure ES5/ES2020).
  // Core modules use ES2021 logical assignment (??=, Chrome 85+); if an older Android WebView
  // fails to parse the main module, surface a clear bilingual upgrade notice instead of hanging.
  (function installPreModuleWebViewGate() {
    var MIN_WEBVIEW_MAJOR = 85;
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? String(navigator.userAgent) : '';
    var isAndroidUa = /android/i.test(ua);
    var m = ua.match(/(?:Chrome|Chromium|EdgA|WebView)\/(\d+)\./i);
    var major = m ? parseInt(m[1], 10) : 0;
    var missingCoreRuntime = (typeof Promise === 'undefined')
      || (typeof Promise.allSettled !== 'function')
      || (typeof globalThis === 'undefined');
    var unsupportedWebView = (isAndroidUa && major > 0 && major < MIN_WEBVIEW_MAJOR) || missingCoreRuntime;
    var rootGlobal = (typeof globalThis !== 'undefined') ? globalThis : (typeof window !== 'undefined' ? window : {});
    rootGlobal.__LINDEN_WEBVIEW_GATE__ = {
      minMajor: MIN_WEBVIEW_MAJOR,
      detectedMajor: major || 0,
      isAndroid: isAndroidUa,
      unsupported: unsupportedWebView
    };
    if (!unsupportedWebView || typeof window === 'undefined' || typeof document === 'undefined') return;
    var showUpgradeNotice = function () {
      if (rootGlobal.__LINDEN_APP_BOOTED__) return;
      var root = document.documentElement;
      if (root) root.dataset.startupView = 'error';
      var label = document.getElementById('startup-loading-label');
      if (!label) return;
      var isEn = false;
      try {
        var saved = localStorage.getItem('linden_leaf_locale');
        var navLang = (navigator.language || '').toLowerCase();
        isEn = saved ? (saved === 'en' || saved.indexOf('en-') === 0) : (navLang.indexOf('en') === 0);
      } catch (e) {}
      var verText = major > 0 ? String(major) : 'legacy';
      label.textContent = isEn
        ? ('System WebView (' + verText + ') is too old to run Linden Leaf (requires Chrome ' + MIN_WEBVIEW_MAJOR + '+). Please update Android System WebView.')
        : ('当前系统 WebView（' + verText + '）版本过低，无法启动 Linden Leaf（需要 Chrome ' + MIN_WEBVIEW_MAJOR + '+），请先更新 Android System WebView。');
    };
    window.addEventListener('error', function () {
      if (!rootGlobal.__LINDEN_APP_BOOTED__) setTimeout(showUpgradeNotice, 0);
    }, true);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(showUpgradeNotice, 1200); }, { once: true });
    } else {
      setTimeout(showUpgradeNotice, 1200);
    }
  })();
})();
