/**
 * Rolmo Host-Agnostic Static Config & Signaling Router
 * ----------------------------------------------------
 * Loads ./config.json relative to window.location.origin with a short timeout.
 * If the signaling backend is offline, unconfigured, or times out, the Web Player
 * silently skips backend signaling and continues client-side playback/import.
 */
(function (global) {
  "use strict";

  var CONFIG_TIMEOUT_MS = 4000;
  var DEFAULT_API_URL = "https://rolmo.onrender.com";
  var _nativeFetch = global.fetch ? global.fetch.bind(global) : null;
  var _NativeEventSource = global.EventSource || null;
  var _baseUrl = "";
  var _configData = null;

  function normalizeBaseUrl(url) {
    if (!url || typeof url !== "string") return "";
    return url.trim().replace(/\/+$/, "");
  }

  function isPlaceholderUrl(url) {
    return (
      !url ||
      url.indexOf("REPLACE_WITH_") !== -1 ||
      url.indexOf("YOUR_") !== -1
    );
  }

  function isBackendPath(path) {
    if (!path || typeof path !== "string") return false;
    return (
      path.indexOf("/api/") === 0 ||
      path === "/api" ||
      path.indexOf("/stream/") === 0 ||
      path.indexOf("/video_stream/") === 0 ||
      path.indexOf("/auth/") === 0 ||
      path.indexOf("/cover/") === 0 ||
      path.indexOf("/art/") === 0 ||
      path === "/health"
    );
  }

  function showBlockedOverlay(announcement, websiteUrl) {
    if (!global.document) return;
    var render = function () {
      if (global.document.getElementById("rolmo-killswitch-overlay")) return;
      var el = global.document.createElement("div");
      el.id = "rolmo-killswitch-overlay";
      el.style.cssText =
        "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;" +
        "background:rgba(4,13,10,0.96);color:#eafff3;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;";
      var card = global.document.createElement("div");
      card.style.cssText =
        "max-width:420px;width:100%;background:#0a130e;border:1px solid #1c3328;border-radius:18px;padding:28px 24px;text-align:center;";
      var h = global.document.createElement("h2");
      h.textContent = "Rolmo Temporarily Unavailable";
      h.style.cssText = "margin:0 0 10px;font-size:19px;color:#fff;";
      var p = global.document.createElement("p");
      p.textContent =
        announcement ||
        "Rolmo is currently unavailable for maintenance. Please check back soon.";
      p.style.cssText = "margin:0 0 20px;font-size:13.5px;line-height:1.5;color:#a7f3d0;";
      card.appendChild(h);
      card.appendChild(p);
      var target = !isPlaceholderUrl(websiteUrl)
        ? websiteUrl
        : (global.location && global.location.origin) || "";
      if (target) {
        var btn = global.document.createElement("a");
        btn.href = target;
        btn.textContent = "Open Website";
        btn.style.cssText =
          "display:inline-block;padding:10px 20px;border-radius:999px;background:#00e676;color:#03110a;" +
          "font-weight:700;font-size:13px;text-decoration:none;";
        card.appendChild(btn);
      }
      el.appendChild(card);
      global.document.body.appendChild(el);
    };
    if (global.document.body) render();
    else global.document.addEventListener("DOMContentLoaded", render, { once: true });
  }

  function loadConfig() {
    if (!_nativeFetch) return Promise.resolve("");
    var cfgUrl = "/config.json";
    try {
      if (global.location && global.location.origin && global.location.origin !== "null") {
        cfgUrl = global.location.origin + "/config.json";
      }
    } catch (_) {}

    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl
      ? setTimeout(function () {
          try { ctrl.abort(); } catch (_) {}
        }, CONFIG_TIMEOUT_MS)
      : null;

    var opts = { method: "GET", cache: "no-store" };
    if (ctrl) opts.signal = ctrl.signal;

    return _nativeFetch(cfgUrl, opts)
      .then(function (res) {
        if (!res || !res.ok) return null;
        return res.json();
      })
      .then(function (cfg) {
        if (!cfg || typeof cfg !== "object") return "";
        _configData = cfg;
        if (cfg.enabled === false) {
          showBlockedOverlay(String(cfg.announcement || "").trim(), String(cfg.website_url || "").trim());
        }
        var api = normalizeBaseUrl(cfg.api_url || "");
        if (!isPlaceholderUrl(api)) {
          _baseUrl = api;
        } else {
          _baseUrl = DEFAULT_API_URL;
        }
        return _baseUrl;
      })
      .catch(function () {
        if (!_baseUrl) _baseUrl = DEFAULT_API_URL;
        return _baseUrl;
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  var _readyPromise = loadConfig();

  function resolveUrl(inputUrl) {
    if (!inputUrl || typeof inputUrl !== "string") return inputUrl;
    var trimmed = inputUrl.trim();
    if (/^https?:\/\//i.test(trimmed) || trimmed.indexOf("blob:") === 0 || trimmed.indexOf("data:") === 0) {
      return trimmed;
    }
    if (isBackendPath(trimmed) && _baseUrl) {
      return _baseUrl + trimmed;
    }
    return trimmed;
  }

  if (_nativeFetch) {
    global.fetch = function (input, init) {
      var rawUrl = typeof input === "string" ? input : (input && input.url ? input.url : "");
      var isRelativeBackendCall = false;
      var relativePath = rawUrl;

      try {
        if (typeof rawUrl === "string") {
          if (isBackendPath(rawUrl)) {
            isRelativeBackendCall = true;
          } else if (global.location && rawUrl.indexOf(global.location.origin + "/") === 0) {
            var stripped = rawUrl.slice(global.location.origin.length);
            if (isBackendPath(stripped)) {
              isRelativeBackendCall = true;
              relativePath = stripped;
            }
          }
        }
      } catch (_) {}

      if (!isRelativeBackendCall) {
        return _nativeFetch(input, init);
      }

      return _readyPromise.then(function () {
        var resolvedBase = _baseUrl || DEFAULT_API_URL;
        var targetUrl = resolvedBase + relativePath;
        var corsInit = Object.assign({}, init || {}, { mode: "cors" });
        if (typeof input === "string") {
          return _nativeFetch(targetUrl, corsInit);
        }
        try {
          return _nativeFetch(new Request(targetUrl, input), corsInit);
        } catch (_) {
          return _nativeFetch(targetUrl, corsInit);
        }
      });
    };
  }

  if (_NativeEventSource) {
    global.EventSource = function (url, eventSourceInitDict) {
      var resolved = resolveUrl(url);
      return new _NativeEventSource(resolved, eventSourceInitDict);
    };
    global.EventSource.prototype = _NativeEventSource.prototype;
    global.EventSource.CONNECTING = _NativeEventSource.CONNECTING;
    global.EventSource.OPEN = _NativeEventSource.OPEN;
    global.EventSource.CLOSED = _NativeEventSource.CLOSED;
  }

  global.RolmoBackend = {
    get ready() {
      return _readyPromise;
    },
    getBaseUrl: function () {
      return _baseUrl;
    },
    getConfig: function () {
      return _configData;
    },
    resolveUrl: resolveUrl,
    discover: function () {
      return _readyPromise;
    },
    rediscover: function () {
      _readyPromise = loadConfig();
      return _readyPromise;
    }
  };
})(window);
