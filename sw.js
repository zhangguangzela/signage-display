const CACHE = "signage-pages-v11";
const SHELL = ["player.html", "styles.css", "player.js", "status.js", "vendor/mqtt.min.js", "sw.js"];

// 网络-first 的壳/清单请求最多等 6 秒；超时或失败立即回退到本地缓存，
// 这样电视在 GitHub Pages 抽风时重载不会卡在加载脚本上。
// 不依赖 AbortController（老 WebView 可能没有），用 Promise.race 计时。
const NET_TIMEOUT_MS = 6000;

function fetchWithTimeout(request, ms) {
  var options = {};
  var controller = null;
  var timer = null;
  if (typeof AbortController !== "undefined") {
    controller = new AbortController();
    options.signal = controller.signal;
  }
  var timedOut = new Promise(function (resolve, reject) {
    timer = setTimeout(function () {
      if (controller) { try { controller.abort(); } catch (err) {} }
      reject(new Error("network timeout"));
    }, ms);
  });
  return Promise.race([fetch(request, options), timedOut]).then(function (response) {
    clearTimeout(timer);
    return response;
  }, function (err) {
    clearTimeout(timer);
    throw err;
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => cache.delete(key)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.endsWith("/manifest.json")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const response = await fetchWithTimeout(request, NET_TIMEOUT_MS);
          if (response.ok) {
            // 固定键覆盖写，避免 ?ts= 每次不同把 manifest 副本越攒越满
            try { await cache.put("manifest.json", response.clone()); } catch (cacheErr) {}
          }
          return response;
        } catch (error) {
          const cached = await cache.match(request, { ignoreSearch: true });
          if (cached) return cached;
          throw error;
        }
      })()
    );
    return;
  }

  if (url.pathname.includes("/decks/") && url.pathname.endsWith(".png")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response.ok) await cache.put(request, response.clone());
          return response;
        } catch (error) {
          return new Response("offline", { status: 503 });
        }
      })()
    );
    return;
  }

  if (url.pathname.includes("/vendor/")) {
    // The MQTT bundle is large and never changes within a cache version.
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      })()
    );
    return;
  }

  if (url.pathname.endsWith("/player.html") || url.pathname.endsWith("/styles.css") ||
      url.pathname.endsWith("/player.js") || url.pathname.endsWith("/status.js")) {
    // Network-first for the shell so a new player/code reaches the TV on
    // reload; fall back to cache when offline.
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const response = await fetchWithTimeout(request, NET_TIMEOUT_MS);
          if (response.ok) {
            try { await cache.put(request, response.clone()); } catch (cacheErr) {}
          }
          return response;
        } catch (error) {
          const cached = await cache.match(request, { ignoreSearch: true });
          if (cached) return cached;
          throw error;
        }
      })()
    );
  }
});
