(function () {
  "use strict";

  var params = new URLSearchParams(location.search);
  var requestedDevice = params.get("device") || "";
  var device = requestedDevice || localStorage.getItem("signage_device") || "";
  var code = params.get("code") || "";
  var fallback = params.get("fallback") || "";
  var unbound = false;
  var statusEl = document.getElementById("status");
  var badgeEl = document.getElementById("badge");
  var stageEl = document.getElementById("stage");
  var frameEl = document.getElementById("frame");
  var standbyEl = document.getElementById("standby");
  var standbyTitleEl = document.getElementById("standby-title");
  var standbyDetailEl = document.getElementById("standby-detail");
  var standbyClockEl = document.getElementById("standby-clock");
  var images = [document.getElementById("slide-a"), document.getElementById("slide-b")];
  var visible = 0;
  var manifest = null;
  var activeKey = "";
  var activeName = "";
  var activeConfig = null;
  var activeDeckId = "";
  var activePlaylist = null;
  var items = [];
  var index = 0;
  var timer = null;
  var mode = "loading";
  var statusClient = null;
  var statusReady = false;
  var leaving = false;          // 主动刷新页面时不要报离线，否则会误触发提醒
  var lastStateAt = 0;          // 最近一次心跳真正发出去的时间
  var statusFaultSince = 0;     // 状态上报开始不健康的时间（看门狗用）
  var clockTimer = null;
  var apkVersion = params.get("apk") || "";
  var paused = false;
  var hudEl = document.getElementById("hud");
  var hudStateEl = document.getElementById("hud-state");
  var hudInfoEl = document.getElementById("hud-info");
  var hudTimer = null;
  var pausedEl = document.getElementById("paused");
  var digitBuffer = "";
  var digitTimer = null;

  if (device) localStorage.setItem("signage_device", device);

  function showStatus(text, detail) {
    statusEl.classList.remove("hidden");
    statusEl.textContent = String(text || "");
    if (detail) {
      var small = document.createElement("small");
      small.textContent = String(detail);
      statusEl.appendChild(small);
    }
  }

  function hideStatus() {
    statusEl.classList.add("hidden");
    statusEl.textContent = "";
  }

  function playlistOf(id) {
    return manifest && manifest.playlists ? manifest.playlists[id] : null;
  }

  function deviceConfig() {
    unbound = false;
    if (!manifest || !manifest.devices) return null;
    if (device) {
      if (manifest.devices[device]) return manifest.devices[device];
      // A fresh APK starts as its own device ID, with the lobby as a
      // temporary fallback. Once the admin adds that ID, the next
      // manifest poll switches the TV to real content automatically.
      if (fallback && manifest.devices[fallback]) {
        unbound = true;
        return manifest.devices[fallback];
      }
      return null;
    }
    var keys = Object.keys(manifest.devices);
    if (!keys.length) return null;
    device = keys[0];
    localStorage.setItem("signage_device", device);
    return manifest.devices[device];
  }

  function parseClock(value) {
    if (typeof value === "number" && isFinite(value)) return Math.round(value);
    var text = String(value === undefined || value === null ? "" : value).trim();
    var match = text.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    var hour = Number(match[1]);
    var minute = Number(match[2]);
    if (hour === 24 && minute === 0) return 1440;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return hour * 60 + minute;
  }

  function pad2(number) {
    return String(number).padStart(2, "0");
  }

  function clockText(minutes) {
    var value = Math.round(minutes) % 1440;
    if (value < 0) value += 1440;
    return pad2(Math.floor(value / 60)) + ":" + pad2(value % 60);
  }

  function windowsOf(config) {
    if (!config || !Array.isArray(config.windows)) return [];
    return config.windows.filter(function (entry) {
      return entry && parseClock(entry.start) !== null && parseClock(entry.end) !== null;
    });
  }

  function inWindow(minutes, start, end) {
    if (start === end) return true;
    if (end > start) return minutes >= start && minutes < end;
    return minutes >= start || minutes < end;
  }

  function windowMatches(slot, day, minutes) {
    var days = Array.isArray(slot.days) && slot.days.length ? slot.days : [0, 1, 2, 3, 4, 5, 6];
    if (days.indexOf(day) < 0) return false;
    return inWindow(minutes, parseClock(slot.start), parseClock(slot.end));
  }

  function activeWindow(config) {
    var now = new Date();
    var day = now.getDay();
    var minutes = now.getHours() * 60 + now.getMinutes();
    var windows = windowsOf(config);
    for (var i = 0; i < windows.length; i += 1) {
      if (windowMatches(windows[i], day, minutes)) return windows[i];
    }
    return null;
  }

  function nextWindowStart(config) {
    var windows = windowsOf(config);
    if (!windows.length) return "";
    var now = new Date();
    var best = null;
    for (var offset = 0; offset < 8 && best === null; offset += 1) {
      var probe = new Date(now.getTime() + offset * 86400000);
      var day = probe.getDay();
      for (var i = 0; i < windows.length; i += 1) {
        var days = Array.isArray(windows[i].days) && windows[i].days.length
          ? windows[i].days
          : [0, 1, 2, 3, 4, 5, 6];
        if (days.indexOf(day) < 0) continue;
        var start = parseClock(windows[i].start);
        var candidate = new Date(probe.getFullYear(), probe.getMonth(), probe.getDate());
        candidate.setMinutes(start);
        if (candidate.getTime() <= now.getTime()) continue;
        if (best === null || candidate.getTime() < best.getTime()) best = candidate;
      }
    }
    if (best === null) return "";
    var names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    var today = now.toDateString() === best.toDateString();
    var tomorrow = new Date(now.getTime() + 86400000).toDateString() === best.toDateString();
    var label = today ? "今天" : (tomorrow ? "明天" : names[best.getDay()]);
    return label + " " + pad2(best.getHours()) + ":" + pad2(best.getMinutes());
  }

  function choosePlaylist() {
    var cfg = deviceConfig();
    if (!cfg) return { kind: "missing" };
    if (cfg.enabled === false) return { kind: "disabled", config: cfg };
    if (cfg.mode === "windowed" && windowsOf(cfg).length && !activeWindow(cfg)) {
      return { kind: "standby", config: cfg };
    }
    var deckId = cfg.deck || cfg.default_playlist || "";
    var deck = playlistOf(deckId);
    if (!deck) return { kind: "empty", config: cfg };
    return { kind: "playing", id: deckId, playlist: deck, config: cfg };
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function mediaUrl(item, playlist) {
    var version = playlist && playlist.version ? playlist.version : "";
    return item.key + (version ? "?v=" + encodeURIComponent(version) : "");
  }

  function prefetch(list, playlist) {
    var queue = list.slice();
    function run() {
      var item = queue.shift();
      if (!item) return;
      var img = new Image();
      img.onload = img.onerror = run;
      img.src = mediaUrl(item, playlist);
    }
    for (var i = 0; i < 3; i += 1) run();
  }

  function speedFor(config, item) {
    var speed = Number(config && config.speed);
    if (!speed || speed < 3) speed = Number(item && item.duration) || 10;
    return Math.max(3, Math.min(120, speed));
  }

  function updatedText(playlist) {
    var raw = playlist && playlist.updated_at;
    if (!raw) return "";
    var date = new Date(raw);
    if (isNaN(date.getTime())) return "";
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    var hm = pad(date.getHours()) + ":" + pad(date.getMinutes());
    var now = new Date();
    var sameDay = date.getFullYear() === now.getFullYear()
      && date.getMonth() === now.getMonth()
      && date.getDate() === now.getDate();
    return "最后更新 " + (sameDay ? hm : pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + hm);
  }

  function badgeText(page, total) {
    var parts = [];
    if (code) parts.push(code);
    if (unbound) parts.push("未绑定");
    if (activeName || device) parts.push(activeName || device);
    if (page && total) parts.push(page + "/" + total);
    var updated = updatedText(activePlaylist);
    if (updated) parts.push(updated);
    return parts.join(" · ");
  }

  // ------------------------------------------------------------ 遥控按键
  // 电视遥控器的方向键/OK/数字键在浏览器里就是普通键盘事件：
  // ← →（或频道加减）翻页，OK 暂停/继续，↑ 显示信息，↓ 收起，数字直接跳页。

  function hudLabel() {
    if (mode === "playing") return paused ? "已暂停" : "播放中";
    if (mode === "standby") return "非播放时段";
    if (mode === "missing") return "未绑定";
    return "等待中";
  }

  function hudInfo() {
    var parts = [];
    if (mode === "playing" && items.length) {
      parts.push("第 " + (index + 1) + "/" + items.length + " 页");
      parts.push(speedFor(activeConfig, items[index]) + " 秒/页");
    }
    if (activeName || device) parts.push(activeName || device);
    if (apkVersion) parts.push("APK " + apkVersion);
    parts.push(pad2(new Date().getHours()) + ":" + pad2(new Date().getMinutes()));
    return parts.join(" · ");
  }

  function toggleHud() {
    if (!hudEl) return;
    if (hudEl.classList.contains("show")) hideHud();
    else showHud(hudLabel());
  }

  function hideHud() {
    if (!hudEl) return;
    hudEl.classList.remove("show");
    setTimeout(function () {
      if (!hudEl.classList.contains("show")) hudEl.classList.add("hidden");
    }, 240);
    if (hudTimer) {
      clearTimeout(hudTimer);
      hudTimer = null;
    }
  }

  function showHud(label) {
    if (!hudEl) return;
    if (hudStateEl) hudStateEl.textContent = label || hudLabel();
    if (hudInfoEl) hudInfoEl.textContent = hudInfo();
    hudEl.classList.remove("hidden");
    hudEl.classList.add("show");
    if (hudTimer) clearTimeout(hudTimer);
    hudTimer = setTimeout(hideHud, 4000);
  }

  function setPausedVisual(next) {
    paused = !!next;
    if (pausedEl) pausedEl.classList.toggle("hidden", !paused);
  }

  function setPaused(next) {
    if (mode !== "playing") {
      showHud(hudLabel());
      return;
    }
    paused = next;
    if (pausedEl) pausedEl.classList.toggle("hidden", !paused);
    if (paused) clearTimer();
    else showItem(activeDeckId, activePlaylist);
  }

  function step(delta) {
    if (mode !== "playing" || !items.length) {
      showHud(hudLabel());
      return;
    }
    index = (index + delta + items.length) % items.length;
    showItem(activeDeckId, activePlaylist);
  }

  function jumpTo(page) {
    if (mode !== "playing" || !items.length) {
      showHud(hudLabel());
      return;
    }
    var target = Math.max(1, Math.min(items.length, Math.round(page)));
    index = target - 1;
    showItem(activeDeckId, activePlaylist);
  }

  function appendDigit(digit) {
    digitBuffer = (digitBuffer + digit).slice(-3);
    clearTimeout(digitTimer);
    digitTimer = setTimeout(function () { digitBuffer = ""; }, 1500);
    var page = parseInt(digitBuffer, 10);
    if (page) jumpTo(page);          // 立即跳；接着再按数字会修正到两位数/三位数
  }

  function onKey(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    var code = event.keyCode || event.which || 0;
    var handled = true;
    switch (code) {
      case 37:                       // ←
      case 33:                       // 频道 -
        step(-1);
        break;
      case 39:                       // →
      case 34:                       // 频道 +
        step(1);
        break;
      case 13:                       // OK / 确定
      case 23:                       // D-pad 中间（部分电视）
      case 66:                       // 小键盘回车
      case 179:                      // 播放/暂停
      case 415:                      // 播放
        if (mode === "playing") setPaused(!paused);
        else showHud(hudLabel());
        break;
      case 38:                       // ↑ 开/关信息条
      case 82:                       // MENU
        toggleHud();
        break;
      case 40:                       // ↓ 收起
      case 27:                       // ESC
        hideHud();
        break;
      default:
        if (code >= 48 && code <= 57) appendDigit(String.fromCharCode(code));
        else if (code >= 96 && code <= 105) appendDigit(String.fromCharCode(code - 48));
        else handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  window.addEventListener("keydown", onKey, true);

  function publishState(force) {
    if (!statusClient || !statusReady || !device) return;
    var payload = {
      v: 1,
      id: device,
      code: code || "",
      name: activeName || (activeConfig && activeConfig.name) || device,
      online: true,
      mode: mode,
      player: "20261226c",
      ts: Date.now()
    };
    if (mode === "playing" && items.length) {
      payload.deck = activeDeckId;
      payload.page = index + 1;
      payload.total = items.length;
      payload.slide = items[index] ? items[index].key : "";
      payload.version = activePlaylist && activePlaylist.version ? activePlaylist.version : "";
      payload.speed = speedFor(activeConfig, items[index]);
    }
    if (mode === "standby") {
      payload.next = nextWindowStart(activeConfig);
    }
    if (statusClient.publish(statusClient.topics.state(device), payload, true)) {
      lastStateAt = Date.now();
    }
  }

  function startStatus() {
    if (statusClient || !window.SignageStatus) return;
    statusReady = !!device;
    var willId = device || requestedDevice || "unknown";
    statusClient = window.SignageStatus.connect({
      clientId: window.SignageStatus.randomId("tv"),
      will: {
        topic: window.SignageStatus.stateTopic(willId),
        payload: { v: 1, id: willId, code: code || "", online: false, mode: "offline", ts: Date.now() },
        qos: 0,
        retain: true
      },
      subscribe: device
        ? [window.SignageStatus.commandTopic(device), window.SignageStatus.broadcastTopic("cmd")]
        : [],
      onConnect: function () { publishState(true); },
      onMessage: function (topic, data) {
        if (!data || !data.cmd) return;
        if (data.cmd === "reload") {
          leaving = true;
          setTimeout(function () { location.reload(); }, 400);
        } else if (data.cmd === "refresh") {
          loadManifest();
        }
      }
    });
  }

  // 状态上报看门狗：心跳通道一旦卡死（或脚本没加载成功）就自己救回来，
  // 不能等下一次人工刷新才恢复，否则监控会把正常播放的电视当掉线。
  var STATUS_RELOAD_DELAYS = [60000, 300000, 900000];   // 1 / 5 / 15 分钟

  function stateReloadCount() {
    try { return Number(sessionStorage.getItem("signage_state_reloads") || 0) || 0; } catch (err) { return 0; }
  }

  function noteStateReload() {
    try {
      sessionStorage.setItem("signage_state_reloads", String(stateReloadCount() + 1));
      sessionStorage.setItem("signage_state_reload_at", String(Date.now()));
    } catch (err) {}
  }

  function resetStateReload() {
    try {
      sessionStorage.removeItem("signage_state_reloads");
      sessionStorage.removeItem("signage_state_reload_at");
    } catch (err) {}
  }

  function statusWatchdog() {
    if (!device) return;
    var now = Date.now();
    if (statusClient && statusClient.connected() && lastStateAt && now - lastStateAt < 60000) {
      statusFaultSince = 0;
      if (stateReloadCount()) resetStateReload();
      return;
    }
    if (!statusFaultSince) statusFaultSince = now;
    var faultMs = now - statusFaultSince;

    // 脚本没加载成功（status.js / mqtt.min.js 缺失）：重连救不了，只能整页重载。
    // 退避 1 / 5 / 15 分钟，避免断网时反复闪屏。
    if (!window.SignageStatus || !window.mqtt) {
      if (faultMs < 60000) return;
      var lastReload = 0;
      try { lastReload = Number(sessionStorage.getItem("signage_state_reload_at") || 0) || 0; } catch (err) {}
      var wait = STATUS_RELOAD_DELAYS[Math.min(stateReloadCount(), STATUS_RELOAD_DELAYS.length - 1)];
      if (now - lastReload < wait) return;
      noteStateReload();
      leaving = true;
      location.reload();
      return;
    }

    // 连接/发布连续 45 秒不健康：丢掉旧 client，换成一条新连接（新 clientId、新 will）。
    if (faultMs >= 45000) {
      if (statusClient) { try { statusClient.close(); } catch (err) {} }
      statusClient = null;
      statusReady = false;
      lastStateAt = 0;
      statusFaultSince = now;
      startStatus();
    } else if (!statusClient) {
      startStatus();
    }
  }

  function showItem(deckId, playlist) {
    var list = playlist.items || [];
    if (!list.length) {
      clearTimer();
      stop("empty", "播放列表为空", "在后台给这台电视上传 PPTX");
      return;
    }
    if (index >= list.length) index = 0;
    var item = list[index];
    var next = images[visible ? 0 : 1];
    var previous = images[visible ? 1 : 0];
    next.onload = function () {
      next.classList.add("visible");
      previous.classList.remove("visible");
      visible = visible ? 0 : 1;
      hideStatus();
    };
    next.onerror = function () { showStatus("图片加载失败", item.key); };
    next.src = mediaUrl(item, playlist);
    badgeEl.textContent = badgeText(index + 1, list.length);
    publishState();
    clearTimer();
    if (!paused) {
      timer = setTimeout(function () {
        index = (index + 1) % list.length;
        showItem(deckId, playlist);
      }, speedFor(activeConfig, item) * 1000);
    }
  }

  function start(deckId, playlist, config) {
    activeConfig = config;
    activeDeckId = deckId;
    activePlaylist = playlist;
    items = playlist.items || [];
    activeName = (config && config.name) || device;
    mode = "playing";
    setPausedVisual(false);
    activeKey = [
      unbound ? "unbound" : "bound",
      deckId,
      playlist.version,
      speedFor(config, {}),
      config.transition || "fade",
      activeName
    ].join("@");
    if (frameEl) frameEl.classList.toggle("no-transition", config.transition === "none");
    document.title = [code, activeName, "看板播放"].filter(Boolean).join(" · ");
    index = 0;
    hideStandby();
    prefetch(items, playlist);
    playlist.config = config;
    showItem(deckId, playlist);
  }

  function hideStandby() {
    if (standbyEl) standbyEl.classList.add("hidden");
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function paintStandby() {
    var now = new Date();
    if (standbyClockEl) {
      standbyClockEl.textContent = pad2(now.getHours()) + ":" + pad2(now.getMinutes());
    }
  }

  function showStandby(config) {
    mode = "standby";
    setPausedVisual(false);
    activeConfig = config;
    activeName = (config && config.name) || device;
    activeKey = "";
    activeDeckId = "";
    activePlaylist = null;
    items = [];
    clearTimer();
    badgeEl.textContent = badgeText();
    hideStatus();
    if (standbyEl) {
      standbyEl.classList.remove("hidden");
      if (standbyTitleEl) standbyTitleEl.textContent = (activeName || "这台电视") + " · 非播放时段";
      if (standbyDetailEl) {
        var next = nextWindowStart(config);
        standbyDetailEl.textContent = next ? "下次播放：" + next : "没有设置播放时段";
      }
      paintStandby();
      if (!clockTimer) clockTimer = setInterval(paintStandby, 1000);
    }
    document.title = [code, activeName, "待机"].filter(Boolean).join(" · ");
    publishState();
  }

  function stop(kind, message, detail) {
    mode = kind;
    setPausedVisual(false);
    activeKey = "";
    clearTimer();
    badgeEl.textContent = badgeText();
    hideStandby();
    if (message) showStatus(message, detail);
    publishState();
  }

  function apply() {
    var chosen = choosePlaylist();
    if (!chosen || chosen.kind === "missing") {
      stop(
        "missing",
        "设备不存在",
        code ? "电视编号 " + code + " 还没在后台添加" : "检查播放地址里的 ?device= 是否与后台编号一致"
      );
      return;
    }
    if (chosen.kind === "disabled") {
      stop("disabled", "这台电视已停用", "在后台启用后会恢复播放");
      return;
    }
    if (chosen.kind === "standby") {
      if (mode !== "standby") showStandby(chosen.config);
      return;
    }
    if (chosen.kind === "empty") {
      stop("empty", "没有可播放的内容", "在后台给这台电视上传 PPTX");
      return;
    }
    var key = [
      unbound ? "unbound" : "bound",
      chosen.id,
      chosen.playlist.version,
      speedFor(chosen.config, {}),
      chosen.config.transition || "fade",
      chosen.config.name || ""
    ].join("@");
    hideStandby();
    hideStatus();
    if (key !== activeKey) {
      start(chosen.id, chosen.playlist, chosen.config);
    }
  }

  // 清单刷新：一次拉不到就快速重试一次并设超时，避免被卡住的连接拖住。
  // 播放器手里已有清单（内存或本地缓存）时，网络抖动期间继续正常播放，
  // 不再弹出遮挡看板的缓存提示；下一个 20 秒周期会自动再拉。
  var MANIFEST_TIMEOUT_MS = 8000;
  var manifestBusy = false;

  function fetchManifestOnce() {
    return new Promise(function (resolve, reject) {
      var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, MANIFEST_TIMEOUT_MS) : null;
      var options = { cache: "no-store" };
      if (controller) options.signal = controller.signal;
      fetch("manifest.json?ts=" + Date.now(), options).then(function (response) {
        if (timer) clearTimeout(timer);
        if (!response.ok) throw new Error("HTTP " + response.status);
        return response.json();
      }).then(resolve, function (err) {
        if (timer) clearTimeout(timer);
        reject(err);
      });
    });
  }

  async function fetchManifestWithRetry() {
    try {
      return await fetchManifestOnce();
    } catch (firstErr) {
      await new Promise(function (resolve) { setTimeout(resolve, 800); });
      return await fetchManifestOnce();
    }
  }

  async function loadManifest() {
    if (manifestBusy) return;
    manifestBusy = true;
    var next = null;
    try {
      next = await fetchManifestWithRetry();
    } catch (err) {
      manifestBusy = false;
      if (manifest) return;  // 内存里已有清单：静默续播，下个周期再拉
      var cachedManifest = null;
      try {
        cachedManifest = JSON.parse(localStorage.getItem("signage_manifest") || "null");
      } catch (cacheErr) { cachedManifest = null; }
      if (cachedManifest) {
        manifest = cachedManifest;
        try {
          apply();           // 用本地缓存继续播放，不显示缓存提示卡片
        } catch (applyErr) {
          manifest = null;
          stop("error", "播放数据异常", "稍后自动重试…");
        }
        return;
      }
      stop("error", "网络连接失败", "正在自动重试…");
      return;
    }
    manifestBusy = false;
    manifest = next;
    try {
      localStorage.setItem("signage_manifest", JSON.stringify(manifest));
    } catch (storageErr) { /* 存不了缓存不影响播放 */ }
    try {
      apply();
    } catch (applyErr) {
      stop("error", "播放数据异常", "稍后自动重试…");
    }
  }

  function fitFrame() {
    if (!frameEl) return;
    var width = window.innerWidth || document.documentElement.clientWidth;
    var height = window.innerHeight || document.documentElement.clientHeight;
    if (!width || !height) return;
    var ratio = 16 / 9;
    if (width / height > ratio) {
      frameEl.style.width = Math.round(height * ratio) + "px";
      frameEl.style.height = height + "px";
    } else {
      frameEl.style.width = width + "px";
      frameEl.style.height = Math.round(width / ratio) + "px";
    }
  }

  async function wakeLock() {
    if (!("wakeLock" in navigator)) return;
    try { await navigator.wakeLock.request("screen"); } catch (err) {}
  }

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      wakeLock();
      loadManifest();
      publishState(true);
      statusWatchdog();
    }
  });
  window.addEventListener("online", function () {
    loadManifest();
    statusWatchdog();
  });
  window.addEventListener("resize", fitFrame);
  window.addEventListener("orientationchange", function () {
    setTimeout(fitFrame, 100);
  });
  window.addEventListener("pagehide", function (event) {
    if (leaving || event.persisted) return;
    if (statusClient && statusReady && device) {
      statusClient.publish(
        statusClient.topics.state(device),
        { v: 1, id: device, code: code || "", online: false, mode: "offline", ts: Date.now() },
        true
      );
    }
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () {});
  }
  fitFrame();
  wakeLock();
  loadManifest().then(function () {
    startStatus();
    setInterval(function () { publishState(true); }, 20000);
  });
  setInterval(loadManifest, 20000);
  setInterval(statusWatchdog, 10000);
})();
