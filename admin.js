(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var REPO = "zhangguangzela/signage-serverless";
  var OUTPUT_REPO = "zhangguangzela/signage-display";
  var BRANCH = "main";
  var PAGES = "https://zhangguangzela.github.io/signage-display/";
  var DAYS = ["日", "一", "二", "三", "四", "五", "六"];
  var SPEEDS = [5, 10, 15, 20, 30, 60];
  var PPTX_SOFT_LIMIT = 20 * 1024 * 1024;
  var PPTX_HARD_LIMIT = 60 * 1024 * 1024;
  var LIVE_STALE_MS = 45000;

  var state = {
    token: sessionStorage.getItem("signage_gh_token") || "",
    user: sessionStorage.getItem("signage_user") || "",
    auth: null,
    config: null,
    manifest: null,
    dirty: false,
    preview: null,
    expanded: {},
    live: {},
    liveConnected: false,
    liveAvailable: true,
    statusClient: null,
    saving: false,
    lastPublish: null
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeButton(text, className, onClick) {
    var node = el("button", className || "", text);
    node.type = "button";
    if (onClick) node.addEventListener("click", onClick);
    return node;
  }

  function field(labelText, input) {
    var wrap = el("div", "field");
    wrap.appendChild(el("div", "field-label", labelText));
    wrap.appendChild(input);
    return wrap;
  }

  function setStatus(target, text, cls) {
    if (!target) return;
    target.textContent = text || "";
    target.className = "status " + (cls || "");
  }

  function setGlobal(text, cls) {
    setStatus($("global-status"), text || "", cls || "");
  }

  function updateSaveLabel() {
    $("save-all").textContent = state.dirty ? "保存全部 *" : "保存全部";
  }

  function markDirty() {
    state.dirty = true;
    updateSaveLabel();
  }

  function clamp(number, low, high) {
    number = Number(number);
    if (!isFinite(number)) number = low;
    return Math.max(low, Math.min(high, number));
  }

  function pad2(number) {
    return String(number).padStart(2, "0");
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function toTime(minutes) {
    var value = Math.round(Number(minutes) || 0) % 1440;
    if (value < 0) value += 1440;
    return pad2(Math.floor(value / 60)) + ":" + pad2(value % 60);
  }

  function parseTime(value) {
    if (typeof value === "number" && isFinite(value)) return Math.round(value);
    var text = String(value === undefined || value === null ? "" : value).trim();
    if (!text) return null;
    var match = text.match(/^(\d{1,2}):(\d{2})$/);
    if (match) {
      var hour = Number(match[1]);
      var minute = Number(match[2]);
      if (hour === 24 && minute === 0) return 1440;
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
      return hour * 60 + minute;
    }
    if (/^\d+$/.test(text)) return Number(text);
    return null;
  }

  function normalizeTime(value) {
    var minutes = parseTime(value);
    if (minutes === null) return "08:00";
    return toTime(minutes);
  }

  function shiftTime(value, delta) {
    var minutes = parseTime(value);
    if (minutes === null) minutes = 480;
    return toTime(minutes + delta);
  }

  function normalizeDays(value) {
    if (value === undefined || value === null || value === "") return [0, 1, 2, 3, 4, 5, 6];
    if (typeof value === "string") value = value.split(",");
    if (!Array.isArray(value)) value = [value];
    var days = [];
    (value || []).forEach(function (day) {
      var number = Number(day);
      if (number >= 0 && number <= 6 && days.indexOf(number) < 0) days.push(number);
    });
    days.sort(function (a, b) { return a - b; });
    return days.length ? days : [0, 1, 2, 3, 4, 5, 6];
  }

  function pageUrl(deviceId) {
    return PAGES + "player.html?device=" + encodeURIComponent(deviceId);
  }

  function mediaUrl(item, playlist) {
    var version = playlist && playlist.version ? playlist.version : "";
    return PAGES + item.key + "?v=" + encodeURIComponent(version);
  }

  function slideUrl(payload) {
    if (!payload || !payload.slide) return "";
    var key = String(payload.slide);
    if (key.indexOf("decks/") !== 0 || key.indexOf("..") >= 0) return "";
    return PAGES + key + "?v=" + encodeURIComponent(payload.version || "");
  }

  function fetchWithTimeout(url, timeoutMs) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 6000);
    return fetch(url, { cache: "no-store", signal: controller.signal }).finally(function () {
      clearTimeout(timer);
    });
  }

  async function loadAuth(preferRaw) {
    var stamp = "?ts=" + Date.now();
    var urls = preferRaw
      ? ["https://raw.githubusercontent.com/" + OUTPUT_REPO + "/main/auth.json" + stamp, "auth.json" + stamp]
      : ["auth.json" + stamp, "https://raw.githubusercontent.com/" + OUTPUT_REPO + "/main/auth.json" + stamp];
    for (var i = 0; i < urls.length; i += 1) {
      try {
        var response = await fetchWithTimeout(urls[i], 5000);
        if (!response.ok) continue;
        var data = await response.json();
        if (data && data.ciphertext) return data;
      } catch (err) {
        /* try the next source */
      }
    }
    return null;
  }

  function showLogin(message) {
    $("login").classList.remove("hidden");
    $("app").classList.add("hidden");
    $("login-error").textContent = message || "";
    $("login-error").className = "status error";
    $("password").value = "";
  }

  function showApp() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
  }

  async function login() {
    var username = $("username").value.trim();
    var password = $("password").value;
    if (!username || !password) throw new Error("请输入用户名和密码");

    var auth = state.auth || await loadAuth(false);
    if (!auth) {
      throw new Error("后台还没有设置账号，请先打开 setup.html 设置一次");
    }

    var token;
    try {
      token = await SignageAuth.decryptToken(auth, username, password);
    } catch (err) {
      var fresh = await loadAuth(true);
      if (fresh && fresh.ciphertext && fresh.ciphertext !== auth.ciphertext) {
        token = await SignageAuth.decryptToken(fresh, username, password);
        auth = fresh;
      } else {
        throw err;
      }
    }

    SignageAPI.configure({ token: token, repo: REPO, branch: BRANCH });
    await SignageAPI.gh("/user");
    state.token = token;
    state.user = username;
    state.auth = auth;
    sessionStorage.setItem("signage_gh_token", token);
    sessionStorage.setItem("signage_user", username);

    await loadApp();
    showApp();
    startLive();
    $("whoami").textContent = "账号: " + username;
    $("new-username").value = username;
    $("auth-warning").classList.toggle("hidden", !auth.must_change);
    setGlobal("", "");
    $("password").value = "";
  }

  async function fetchManifest() {
    try {
      var response = await fetchWithTimeout(PAGES + "manifest.json?ts=" + Date.now(), 8000);
      if (!response.ok) return null;
      return await response.json();
    } catch (err) {
      return null;
    }
  }

  function normalizeWindow(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (parseTime(raw.start) === null || parseTime(raw.end) === null) return null;
    return {
      days: normalizeDays(raw.days),
      start: normalizeTime(raw.start),
      end: normalizeTime(raw.end)
    };
  }

  function normalizeConfig(raw) {
    raw = raw && typeof raw === "object" ? raw : {};
    var rawDevices = raw.devices && typeof raw.devices === "object" ? raw.devices : {};
    var devices = {};
    Object.keys(rawDevices).forEach(function (id) {
      var device = rawDevices[id] || {};
      var deck = String(device.deck || device.default_playlist || "").trim();
      var windows = [];
      var seen = {};
      (Array.isArray(device.windows) ? device.windows : []).forEach(function (entry) {
        var normalized = normalizeWindow(entry);
        if (!normalized) return;
        var key = normalized.days.join(",") + "|" + normalized.start + "|" + normalized.end;
        if (seen[key]) return;
        seen[key] = true;
        windows.push(normalized);
      });
      var mode = device.mode === "windowed" && windows.length ? "windowed" : "always";
      var speed = clamp(Number(device.speed) || 10, 3, 120);
      devices[id] = {
        name: String(device.name || id),
        enabled: device.enabled !== false,
        deck: deck,
        speed: speed,
        transition: device.transition === "none" ? "none" : "fade",
        mode: mode,
        windows: windows
      };
    });
    return { version: 3, devices: devices };
  }

  function configText() {
    return JSON.stringify(state.config, null, 2) + "\n";
  }

  async function loadApp() {
    setGlobal("加载配置…", "");
    var configFile = await SignageAPI.getFile("config/schedule.json");
    if (!configFile || !configFile.text) {
      throw new Error("读不到配置文件");
    }
    state.config = normalizeConfig(JSON.parse(configFile.text));
    state.manifest = await fetchManifest();
    state.dirty = false;
    updateSaveLabel();
    render();
    setGlobal("", "");
  }

  function publishReload() {
    if (!state.statusClient || !state.liveConnected) return;
    state.statusClient.publish(
      state.statusClient.topics.broadcast("cmd"),
      { cmd: "reload", ts: Date.now() },
      false
    );
  }

  async function waitForPublish(beforeGeneratedAt, deckId, statusEl) {
    var started = Date.now();
    while (Date.now() - started < 240000) {
      var seconds = Math.round((Date.now() - started) / 1000);
      if (statusEl) {
        setStatus(statusEl, "正在转换并上线… " + seconds + " 秒（通常 1 分钟内）");
      }
      setGlobal("正在转换并上线… " + seconds + " 秒");
      await sleep(2500);
      var manifest = await fetchManifest();
      if (!manifest || !manifest.generated_at) continue;
      if (manifest.generated_at === beforeGeneratedAt) continue;
      if (deckId && !(manifest.playlists && manifest.playlists[deckId])) continue;
      state.manifest = manifest;
      var elapsed = Math.round((Date.now() - started) / 1000);
      state.lastPublish = { seconds: elapsed, at: new Date() };
      publishReload();
      return { manifest: manifest, seconds: elapsed };
    }
    throw new Error("上线超时，请点“刷新”查看（后台可能较忙）");
  }

  async function saveConfig(statusEl, message) {
    if (state.saving) throw new Error("正在保存，请稍候再试");
    state.saving = true;
    try {
      state.config = normalizeConfig(state.config);
      var fresh = await fetchManifest();
      var before = fresh && fresh.generated_at ? fresh.generated_at : "";
      if (statusEl) setStatus(statusEl, "正在保存…");
      await SignageAPI.putFile("config/schedule.json", SignageAPI.textToBase64(configText()), message || "update device config");
      state.dirty = false;
      updateSaveLabel();
      var result = await waitForPublish(before, null, statusEl);
      render();
      setGlobal("已更新，用时 " + result.seconds + " 秒；电视端会在几秒内自动刷新。", "ok");
    } finally {
      state.saving = false;
    }
  }

  function parseClock(value) {
    var minutes = parseTime(value);
    return minutes === null ? 0 : minutes;
  }

  function inWindow(minutes, start, end) {
    if (start === end) return true;
    if (end > start) return minutes >= start && minutes < end;
    return minutes >= start || minutes < end;
  }

  function liveEntry(id) {
    return state.live[id];
  }

  function liveFresh(entry) {
    if (!entry || !entry.payload) return false;
    if (entry.payload.online === false) return false;
    return (Date.now() - entry.at) < LIVE_STALE_MS;
  }

  function ago(ms) {
    var seconds = Math.round(ms / 1000);
    if (seconds < 3) return "刚刚";
    if (seconds < 60) return seconds + " 秒前";
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + " 分钟前";
    return Math.floor(minutes / 60) + " 小时前";
  }

  function timeText(date) {
    return pad2(date.getHours()) + ":" + pad2(date.getMinutes()) + ":" + pad2(date.getSeconds());
  }

  function updatedText(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    var hm = pad2(date.getHours()) + ":" + pad2(date.getMinutes());
    var now = new Date();
    var sameDay = date.getFullYear() === now.getFullYear()
      && date.getMonth() === now.getMonth()
      && date.getDate() === now.getDate();
    return "最后更新 " + (sameDay ? hm : pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) + " " + hm);
  }

  function deckOf(device) {
    if (!device || !device.deck) return null;
    return state.manifest && state.manifest.playlists ? state.manifest.playlists[device.deck] : null;
  }

  function describeLive(id, device) {
    var entry = liveEntry(id);
    var payload = entry && entry.payload;
    var fresh = liveFresh(entry);
    var deck = deckOf(device);
    var info = {
      chip: "未上报",
      chipClass: "unknown",
      line: "状态未知 · 电视端未上报（重启电视播放器后开始上报）",
      overlay: "未上报 · 显示预排首屏",
      emptyText: "还没有上传 PPT",
      image: "",
      dim: true,
      contentMeta: deck
        ? (deck.items || []).length + " 页" + (updatedText(deck.updated_at) ? " · " + updatedText(deck.updated_at) : "")
        : "还没有上传 PPT"
    };

    if (!device.enabled) {
      info.chip = "已停用";
      info.chipClass = "disabled";
      info.line = "后台已停用，电视端不会播放";
    }

    if (fresh) {
      info.chip = "在线";
      info.chipClass = "online";
      if (payload.mode === "playing" && payload.page && payload.total) {
        info.line = "正在播放 第 " + payload.page + "/" + payload.total + " 页 · 每页 " +
          (payload.speed || 10) + " 秒 · " + ago(Date.now() - entry.at);
        info.overlay = "实时画面 · " + payload.page + "/" + payload.total;
        info.emptyText = "正在播放";
        info.image = slideUrl(payload);
        info.dim = false;
      } else if (payload.mode === "standby") {
        info.line = "在播时段外，待机中" + (payload.next ? " · 下次 " + payload.next : "") +
          " · " + ago(Date.now() - entry.at);
        info.overlay = "待机 · 非播放时段";
        info.emptyText = "待机中（非播放时段）";
        info.image = "";
        info.dim = true;
      } else if (payload.mode === "disabled") {
        info.line = "电视端已停用 · " + ago(Date.now() - entry.at);
        info.overlay = "已停用";
        info.emptyText = "已停用";
        info.image = "";
      } else if (payload.mode === "empty") {
        info.line = "电视端没有可播放的内容 · " + ago(Date.now() - entry.at);
        info.overlay = "没有内容";
        info.emptyText = "还没有上传 PPT";
        info.image = "";
      } else if (payload.mode === "offline") {
        info.chip = "离线";
        info.chipClass = "offline";
        info.line = "离线 · 最后在线 " + timeText(new Date(entry.at));
      }
      if (!device.enabled) {
        info.chip = "已停用";
        info.chipClass = "disabled";
      }
    } else if (entry) {
      info.chip = "离线";
      info.chipClass = "offline";
      info.emptyText = "离线，暂无画面";
      info.line = "离线 · 最后在线 " + timeText(new Date(entry.at)) + "（" + ago(Date.now() - entry.at) + "）";
      if (payload && payload.mode === "playing" && payload.slide) {
        info.image = slideUrl(payload);
        info.overlay = "离线 · 最后画面 " + payload.page + "/" + payload.total;
        info.dim = true;
      } else {
        info.overlay = "离线";
      }
      if (!device.enabled) {
        info.chip = "已停用";
        info.chipClass = "disabled";
        info.line = "后台已停用 · 最后在线 " + timeText(new Date(entry.at));
      }
    } else if (deck) {
      var first = (deck.items || [])[0];
      if (first) {
        info.image = mediaUrl(first, deck);
        info.overlay = "未上报 · 预排首屏 · 共 " + (deck.items || []).length + " 页";
      }
    }
    return info;
  }

  function paintCard(card) {
    var id = card.dataset.id;
    var device = state.config.devices[id];
    if (!device) return;
    var info = describeLive(id, device);

    var chip = card.querySelector(".live-chip");
    if (chip) {
      chip.textContent = info.chip;
      chip.className = "live-chip " + info.chipClass;
    }
    var line = card.querySelector(".live-line");
    if (line) line.textContent = info.line;
    var overlay = card.querySelector(".preview-overlay");
    if (overlay) overlay.textContent = info.overlay;
    var meta = card.querySelector(".content-meta");
    if (meta) meta.textContent = info.contentMeta;

    var image = card.querySelector(".preview-img");
    var empty = card.querySelector(".preview-empty");
    if (!image || !empty) return;
    if (info.emptyText) empty.textContent = info.emptyText;
    if (info.image) {
      if (image.dataset.key !== info.image) {
        image.src = info.image;
        image.dataset.key = info.image;
      }
      image.classList.remove("hidden");
      image.classList.toggle("stale", !!info.dim);
      empty.classList.add("hidden");
    } else {
      image.removeAttribute("src");
      image.dataset.key = "";
      image.classList.add("hidden");
      empty.classList.remove("hidden");
    }
    var previewBox = card.querySelector(".device-preview");
    if (previewBox) previewBox.classList.toggle("offline", !liveFresh(liveEntry(id)));
  }

  function paintAll() {
    var cards = document.querySelectorAll(".device-card");
    Array.prototype.forEach.call(cards, paintCard);
    updateSummary();
  }

  function updateSummary() {
    if (!state.config) return;
    var ids = Object.keys(state.config.devices);
    var online = 0;
    ids.forEach(function (id) {
      if (liveFresh(liveEntry(id))) online += 1;
    });
    var text = ids.length + " 台电视 · " + online + " 台在线";
    if (state.lastPublish) {
      text += " · 上次更新用时 " + state.lastPublish.seconds + " 秒";
    } else if (state.manifest && state.manifest.generated_at) {
      var when = new Date(state.manifest.generated_at);
      if (!isNaN(when.getTime())) {
        text += " · 内容更新于 " + pad2(when.getHours()) + ":" + pad2(when.getMinutes());
      }
    }
    $("live-summary").textContent = text;
  }

  function updateLivePill(status) {
    var pill = $("live-status");
    if (!pill) return;
    var text = "实时状态：连接中…";
    var cls = "live-pill";
    if (status === "connected") { text = "实时状态：已连接"; cls += " online"; }
    else if (status === "offline") { text = "实时状态：重连中…"; cls += " offline"; }
    else if (status === "unavailable") { text = "实时状态：不可用"; cls += " offline"; }
    pill.textContent = text;
    pill.className = cls;
  }

  function startLive() {
    if (!window.SignageStatus || !SignageStatus.available()) {
      state.liveAvailable = false;
      updateLivePill("unavailable");
      return;
    }
    state.statusClient = SignageStatus.connect({
      clientId: SignageStatus.randomId("adm"),
      subscribe: [SignageStatus.allStatesTopic()],
      onStatus: function (status) {
        state.liveConnected = status === "connected";
        updateLivePill(status);
        if (status === "connected") paintAll();
      },
      onMessage: function (topic, data) {
        if (!data || !data.id) return;
        var id = String(data.id);
        var previous = state.live[id];
        state.live[id] = {
          payload: data,
          at: data.online === false && previous ? previous.at : Date.now()
        };
        paintAll();
        renderDiscovered();
      }
    });
  }

  function renderDiscovered() {
    var box = $("discovered");
    if (!box) return;
    var ids = Object.keys(state.live).filter(function (id) {
      return !state.config.devices[id] && liveFresh(state.live[id]);
    });
    box.textContent = "";
    if (!ids.length) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    box.appendChild(el("div", "discovered-title", "发现新电视（还未添加）"));
    ids.forEach(function (id) {
      var payload = state.live[id].payload || {};
      var row = el("div", "discovered-row");
      var text = el("div", "muted small");
      text.textContent = id + " · 在线" +
        (payload.mode === "playing" && payload.total
          ? " · 正在播放第 " + payload.page + "/" + payload.total + " 页"
          : "");
      row.appendChild(text);
      row.appendChild(makeButton("添加这台", "small primary", async function () {
        this.disabled = true;
        try {
          await addDevice(id, "电视 " + id.replace(/^TV-/, ""));
        } catch (err) {
          setGlobal("添加失败：" + err.message, "error");
        } finally {
          this.disabled = false;
        }
      }));
      box.appendChild(row);
    });
  }

  async function addDevice(id, name) {
    if (state.config.devices[id]) throw new Error("这台电视已经添加过了");
    state.config.devices[id] = {
      name: name || id,
      enabled: true,
      deck: "",
      speed: 10,
      transition: "fade",
      mode: "always",
      windows: []
    };
    state.expanded[id] = { preview: true, settings: true };
    markDirty();
    render();
    await saveConfig($("devices-status"), "add device " + id);
    setGlobal("已添加 " + id + "。给它上传一份 PPT 即可开始播放。", "ok");
  }

  function timeControl(slot, fieldName, onChange) {
    var wrap = el("div", "time-control");
    wrap.appendChild(el("span", "time-label", fieldName === "start" ? "开始" : "结束"));
    var value = el("span", "time-value", slot[fieldName]);
    function shift(delta) {
      slot[fieldName] = shiftTime(slot[fieldName], delta);
      value.textContent = slot[fieldName];
      markDirty();
      if (onChange) onChange();
    }
    wrap.appendChild(makeButton("−1h", "tiny", function () { shift(-60); }));
    wrap.appendChild(makeButton("−15", "tiny", function () { shift(-15); }));
    wrap.appendChild(value);
    wrap.appendChild(makeButton("+15", "tiny", function () { shift(15); }));
    wrap.appendChild(makeButton("+1h", "tiny", function () { shift(60); }));
    return wrap;
  }

  function renderWindow(device, slot, index, container, card) {
    var box = el("div", "slot");

    var daysWrap = el("div", "day-buttons");
    var dayButtons = {};
    function paintDays() {
      Object.keys(dayButtons).forEach(function (key) {
        dayButtons[key].classList.toggle("active", slot.days.indexOf(Number(key)) >= 0);
      });
    }
    DAYS.forEach(function (label, day) {
      var button = makeButton(label, "day", function () {
        var position = slot.days.indexOf(day);
        if (position >= 0) {
          if (slot.days.length === 1) return;
          slot.days.splice(position, 1);
        } else {
          slot.days.push(day);
          slot.days.sort(function (a, b) { return a - b; });
        }
        paintDays();
        markDirty();
      });
      dayButtons[day] = button;
      daysWrap.appendChild(button);
    });
    paintDays();

    var presets = el("div", "preset-buttons");
    [["工作日", [1, 2, 3, 4, 5]], ["每天", [0, 1, 2, 3, 4, 5, 6]], ["周末", [0, 6]]].forEach(function (preset) {
      presets.appendChild(makeButton(preset[0], "tiny", function () {
        slot.days = preset[1].slice();
        paintDays();
        markDirty();
      }));
    });

    var hint = el("div", "slot-hint muted small");
    function paintHint() {
      var start = parseClock(slot.start);
      var end = parseClock(slot.end);
      if (start === end) hint.textContent = "全天";
      else if (end < start) hint.textContent = "跨夜到次日 " + slot.end;
      else hint.textContent = "";
    }
    paintHint();

    var times = el("div", "time-row");
    times.appendChild(timeControl(slot, "start", paintHint));
    times.appendChild(timeControl(slot, "end", paintHint));

    var bottom = el("div", "slot-bottom");
    bottom.appendChild(makeButton("删除这个时段", "small danger", function () {
      device.windows.splice(index, 1);
      if (!device.windows.length) device.mode = "always";
      markDirty();
      renderWindows(container, device, card);
    }));

    box.appendChild(daysWrap);
    box.appendChild(presets);
    box.appendChild(times);
    box.appendChild(hint);
    box.appendChild(bottom);
    return box;
  }

  function renderWindows(container, device, card) {
    container.textContent = "";
    if (device.mode !== "windowed") {
      container.appendChild(el("div", "muted small", "全天播放，不受时段限制。"));
      return;
    }
    if (!device.windows.length) {
      container.appendChild(el("div", "muted small", "还没有时段，点下面的按钮添加。"));
    }
    device.windows.forEach(function (slot, index) {
      container.appendChild(renderWindow(device, slot, index, container, card));
    });
  }

  function ensureExpanded(id) {
    if (!state.expanded[id]) state.expanded[id] = { preview: true, settings: false };
    return state.expanded[id];
  }

  function renderDevice(id, device) {
    var expanded = ensureExpanded(id);
    var card = el("article", "device-card" + (device.enabled ? "" : " disabled"));
    card.dataset.id = id;

    var head = el("div", "device-head");
    var info = el("div", "device-info");
    var nameLine = el("div", "device-name");
    nameLine.appendChild(document.createTextNode(device.name || id));
    nameLine.appendChild(el("span", "live-chip unknown", "…"));
    var idLabel = /^TV-/i.test(id) ? "编号: " : "ID: ";
    var idLine = el("div", "muted small", idLabel + id + " · " + (device.enabled ? "已启用" : "已停用"));
    var liveLine = el("div", "live-line muted small", "等待电视上报…");
    var contentMeta = el("div", "content-meta muted small", "");
    info.appendChild(nameLine);
    info.appendChild(idLine);
    info.appendChild(liveLine);
    info.appendChild(contentMeta);

    var headActions = el("div", "row");
    headActions.appendChild(makeButton("预览", "small", function () { openPreview(id, device); }));
    var openLink = el("a", "button small", "打开");
    openLink.href = pageUrl(id);
    openLink.target = "_blank";
    openLink.rel = "noreferrer";
    headActions.appendChild(openLink);
    var toggle = makeButton(device.enabled ? "停用" : "启用", "small", function () {
      device.enabled = !device.enabled;
      card.classList.toggle("disabled", !device.enabled);
      toggle.textContent = device.enabled ? "停用" : "启用";
      idLine.textContent = idLabel + id + " · " + (device.enabled ? "已启用" : "已停用");
      markDirty();
      paintCard(card);
    });
    headActions.appendChild(toggle);
    head.appendChild(info);
    head.appendChild(headActions);
    card.appendChild(head);

    var previewPanel = el("div", "device-panel preview-panel" + (expanded.preview ? "" : " hidden"));
    var settingsPanel = el("div", "device-panel settings-panel" + (expanded.settings ? "" : " hidden"));

    var tools = el("div", "card-tools");
    var fileInput = el("input");
    fileInput.type = "file";
    fileInput.accept = ".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation";
    fileInput.className = "hidden";
    var uploadStatus = el("div", "status upload-status small");
    var uploadButton = makeButton("上传 PPTX", "tiny primary", function () { fileInput.click(); });
    fileInput.addEventListener("change", async function () {
      var file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      uploadButton.disabled = true;
      try {
        await uploadToDevice(id, device, file, uploadStatus);
      } catch (err) {
        setStatus(uploadStatus, "失败：" + err.message, "error");
      } finally {
        uploadButton.disabled = false;
      }
    });
    tools.appendChild(uploadButton);
    tools.appendChild(fileInput);
    var previewToggle = makeButton(expanded.preview ? "收起画面" : "展开画面", "tiny", function () {
      expanded.preview = !expanded.preview;
      previewPanel.classList.toggle("hidden", !expanded.preview);
      previewToggle.textContent = expanded.preview ? "收起画面" : "展开画面";
    });
    var settingsToggle = makeButton(expanded.settings ? "收起设置" : "展开设置", "tiny", function () {
      expanded.settings = !expanded.settings;
      settingsPanel.classList.toggle("hidden", !expanded.settings);
      settingsToggle.textContent = expanded.settings ? "收起设置" : "展开设置";
    });
    tools.appendChild(previewToggle);
    tools.appendChild(settingsToggle);
    card.appendChild(tools);
    card.appendChild(uploadStatus);

    var previewTitle = el("div", "device-panel-title", "实时画面");
    var previewBox = el("div", "device-preview");
    var image = el("img", "preview-img");
    image.alt = (device.name || id) + " 实时画面";
    var empty = el("div", "preview-empty", "还没有上传 PPT");
    var overlay = el("div", "preview-overlay", "");
    previewBox.appendChild(image);
    previewBox.appendChild(empty);
    previewBox.appendChild(overlay);
    previewBox.addEventListener("click", function () { openPreview(id, device); });
    previewPanel.appendChild(previewTitle);
    previewPanel.appendChild(previewBox);
    card.appendChild(previewPanel);

    var settingsTitle = el("div", "device-panel-title", "这台电视的设置");
    settingsPanel.appendChild(settingsTitle);

    var nameInput = el("input");
    nameInput.type = "text";
    nameInput.value = device.name || id;
    nameInput.addEventListener("input", function () {
      device.name = nameInput.value;
      markDirty();
      var nameNode = nameLine.firstChild;
      if (nameNode) nameNode.textContent = nameInput.value || id;
    });
    settingsPanel.appendChild(field("显示名称（随时可改）", nameInput));

    var speeds = SPEEDS.slice();
    if (speeds.indexOf(device.speed) < 0) speeds.push(device.speed);
    speeds.sort(function (a, b) { return a - b; });
    var speedWrap = el("div", "button-row");
    speeds.forEach(function (speed) {
      var button = makeButton(speed + "秒", "small" + (speed === device.speed ? " active" : ""), function () {
        device.speed = speed;
        Array.prototype.forEach.call(speedWrap.children, function (child) {
          child.classList.toggle("active", Number(child.dataset.speed) === device.speed);
        });
        markDirty();
      });
      button.dataset.speed = String(speed);
      speedWrap.appendChild(button);
    });
    settingsPanel.appendChild(field("每页播放速度", speedWrap));

    var transitionWrap = el("div", "button-row");
    [["fade", "淡入"], ["none", "立即"]].forEach(function (item) {
      var button = makeButton(item[1], "small" + (device.transition === item[0] ? " active" : ""), function () {
        device.transition = item[0];
        Array.prototype.forEach.call(transitionWrap.children, function (child) {
          child.classList.toggle("active", child.dataset.transition === device.transition);
        });
        markDirty();
      });
      button.dataset.transition = item[0];
      transitionWrap.appendChild(button);
    });
    settingsPanel.appendChild(field("切换效果", transitionWrap));

    var scheduleField = el("div", "field");
    scheduleField.appendChild(el("div", "field-label", "播放时段"));
    var modeWrap = el("div", "button-row");
    [["always", "全天播放"], ["windowed", "只在指定时段"]].forEach(function (item) {
      var button = makeButton(item[1], "small" + (device.mode === item[0] ? " active" : ""), function () {
        device.mode = item[0];
        if (device.mode === "windowed" && !device.windows.length) {
          device.windows.push({ days: [1, 2, 3, 4, 5], start: "08:00", end: "12:00" });
        }
        Array.prototype.forEach.call(modeWrap.children, function (child) {
          child.classList.toggle("active", child.dataset.mode === device.mode);
        });
        markDirty();
        renderWindows(windowsEl, device, card);
      });
      button.dataset.mode = item[0];
      modeWrap.appendChild(button);
    });
    scheduleField.appendChild(modeWrap);
    var windowsEl = el("div", "slots");
    scheduleField.appendChild(windowsEl);
    var addWindow = makeButton("+ 添加时段", "tiny", function () {
      device.mode = "windowed";
      device.windows.push({
        days: [1, 2, 3, 4, 5],
        start: "08:00",
        end: "12:00"
      });
      Array.prototype.forEach.call(modeWrap.children, function (child) {
        child.classList.toggle("active", child.dataset.mode === "windowed");
      });
      markDirty();
      renderWindows(windowsEl, device, card);
    });
    scheduleField.appendChild(addWindow);
    settingsPanel.appendChild(scheduleField);
    renderWindows(windowsEl, device, card);

    var actions = el("div", "row device-actions");
    var status = el("div", "status device-status");
    actions.appendChild(makeButton("保存这台", "small primary", async function () {
      var button = this;
      button.disabled = true;
      try { await saveConfig(status); } catch (err) { setStatus(status, "失败：" + err.message, "error"); }
      finally { button.disabled = false; }
    }));
    actions.appendChild(makeButton("复制播放地址", "small", function () {
      copyText(pageUrl(id), status);
    }));
    actions.appendChild(makeButton("删除这台", "small danger", async function () {
      if (!confirm("删除电视「" + (device.name || id) + "」？已上传的 PPT 文件不会删除。")) return;
      delete state.config.devices[id];
      delete state.expanded[id];
      delete state.live[id];
      markDirty();
      render();
      try { await saveConfig($("devices-status"), "remove device " + id); } catch (err) { setStatus($("devices-status"), "失败：" + err.message, "error"); }
    }));
    settingsPanel.appendChild(actions);
    settingsPanel.appendChild(status);
    card.appendChild(settingsPanel);

    paintCard(card);
    return card;
  }

  function render() {
    var count = state.config ? Object.keys(state.config.devices).length : 0;
    var online = 0;
    if (state.config) {
      Object.keys(state.config.devices).forEach(function (id) {
        if (liveFresh(liveEntry(id))) online += 1;
      });
    }
    $("live-summary").textContent = count + " 台电视 · " + online + " 台在线";

    var container = $("devices");
    container.textContent = "";
    var ids = Object.keys(state.config.devices);
    ids.forEach(ensureExpanded);
    if (!ids.length) {
      container.appendChild(el("div", "muted", "还没有电视。把 APK 装到电视上，它会自动出现在这里；也可以点“+ 手动添加”。"));
    } else {
      ids.forEach(function (id) {
        container.appendChild(renderDevice(id, state.config.devices[id]));
      });
    }
    renderDiscovered();
    paintAll();
    updateSaveLabel();
  }

  async function refresh() {
    if (state.dirty && !confirm("有未保存的修改，确定刷新？")) return;
    try {
      state.manifest = await fetchManifest();
      var configFile = await SignageAPI.getFile("config/schedule.json");
      state.config = normalizeConfig(JSON.parse(configFile.text));
      state.dirty = false;
      updateSaveLabel();
      render();
      setGlobal("已刷新。", "ok");
    } catch (err) {
      setGlobal("刷新失败：" + err.message, "error");
    }
  }

  function copyText(text, statusEl) {
    function done() { setStatus(statusEl, "已复制到剪贴板。", "ok"); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {
        window.prompt("复制以下内容：", text);
      });
    } else {
      window.prompt("复制以下内容：", text);
    }
  }

  function openPreview(id, device) {
    var deck = deckOf(device);
    if (!deck) {
      setGlobal("「" + (device.name || "这台电视") + "」还没有上传 PPT。", "error");
      return;
    }
    var items = deck.items || [];
    if (!items.length) {
      setGlobal("这份 PPT 还没有生成画面。", "error");
      return;
    }
    var entry = liveEntry(id);
    var payload = entry && entry.payload;
    var startIndex = 0;
    var live = liveFresh(entry) && payload && payload.mode === "playing" && payload.page;
    if (live) startIndex = Math.max(0, Math.min(items.length - 1, payload.page - 1));

    closePreview();
    state.preview = {
      deviceId: id,
      device: device,
      playlist: deck,
      index: startIndex,
      playing: true,
      timer: null,
      speed: clamp(Number(device.speed) || 10, 3, 120),
      live: !!live
    };
    $("preview-title").textContent = device.name || "预览";
    $("preview-meta").textContent = (device.enabled ? "" : "这台已停用 · ") +
      items.length + " 页 · 每页 " + state.preview.speed + " 秒 · " +
      (live ? "实时第 " + payload.page + " 页" : "预排内容");
    $("preview-play").textContent = "暂停";
    var thumbs = $("preview-thumbs");
    thumbs.textContent = "";
    items.forEach(function (item, index) {
      var thumb = el("img", "preview-thumb");
      thumb.src = mediaUrl(item, deck);
      thumb.alt = "第 " + (index + 1) + " 页";
      thumb.addEventListener("click", function () {
        showPreviewSlide(index);
        startPreviewTimer();
      });
      thumbs.appendChild(thumb);
    });
    $("preview-modal").classList.remove("hidden");
    showPreviewSlide(startIndex);
    startPreviewTimer();
  }

  function showPreviewSlide(index) {
    var preview = state.preview;
    if (!preview) return;
    var items = preview.playlist.items || [];
    if (!items.length) return;
    preview.index = ((index % items.length) + items.length) % items.length;
    $("preview-image").src = mediaUrl(items[preview.index], preview.playlist);
    $("preview-counter").textContent = (preview.index + 1) + " / " + items.length;
    Array.prototype.forEach.call($("preview-thumbs").children, function (thumb, itemIndex) {
      thumb.classList.toggle("active", itemIndex === preview.index);
    });
  }

  function clearPreviewTimer() {
    if (state.preview && state.preview.timer) {
      clearTimeout(state.preview.timer);
      state.preview.timer = null;
    }
  }

  function startPreviewTimer() {
    var preview = state.preview;
    if (!preview) return;
    clearPreviewTimer();
    if (!preview.playing) return;
    preview.timer = setTimeout(function () {
      showPreviewSlide(preview.index + 1);
      startPreviewTimer();
    }, preview.speed * 1000);
  }

  function previewNext(delta) {
    if (!state.preview) return;
    showPreviewSlide(state.preview.index + delta);
    startPreviewTimer();
  }

  function closePreview() {
    clearPreviewTimer();
    state.preview = null;
    $("preview-modal").classList.add("hidden");
    $("preview-image").removeAttribute("src");
  }

  async function quickAdd() {
    var code = $("quick-code").value.trim().toUpperCase();
    if (!code) throw new Error("请填电视右下角的编号，例如 TV-7F3A");
    if (!/^[A-Z0-9_-]{1,40}$/.test(code)) {
      throw new Error("编号只能用字母/数字/-/_，最多 40 字");
    }
    if (state.config.devices[code]) throw new Error("编号 " + code + " 已经在后台了");
    $("quick-code").value = "";
    await addDevice(code, /^TV-/.test(code) ? "电视 " + code.replace(/^TV-/, "") : code);
    setStatus($("quick-status"), "已添加 " + code + "。", "ok");
  }

  function openAddDevice() {
    var number = 1;
    while (state.config.devices["TV-" + pad2(number)]) number += 1;
    $("new-device-id").value = "";
    $("new-device-name").value = "电视 " + number;
    $("new-device-error").textContent = "";
    $("add-modal").classList.remove("hidden");
    $("new-device-id").focus();
  }

  async function createDevice() {
    var name = $("new-device-name").value.trim();
    var id = $("new-device-id").value.trim();
    if (!name) throw new Error("请填显示名称");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
      throw new Error("编号只能用字母/数字/-/_，最多 40 字");
    }
    if (state.config.devices[id]) throw new Error("编号已存在");
    $("add-modal").classList.add("hidden");
    await addDevice(id, name);
  }

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + "MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + "KB";
    return bytes + "B";
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error("图片导出失败"));
      }, type, quality);
    });
  }

  async function loadImageBitmap(blob) {
    if (window.createImageBitmap) return window.createImageBitmap(blob);
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("图片解码失败"));
      };
      img.src = url;
    });
  }

  async function compressImage(blob, extension, maxDimension, quality) {
    var image = await loadImageBitmap(blob);
    try {
      var scale = Math.min(1, maxDimension / Math.max(image.width, image.height));
      var width = Math.max(1, Math.round(image.width * scale));
      var height = Math.max(1, Math.round(image.height * scale));
      var canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      var ctx = canvas.getContext("2d");
      if (extension === "jpg" || extension === "jpeg") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(image, 0, 0, width, height);
      return await canvasToBlob(
        canvas,
        extension === "png" ? "image/png" : "image/jpeg",
        quality
      );
    } finally {
      if (image && image.close) image.close();
    }
  }

  async function compressPptx(buffer, maxDimension, quality, label, statusEl) {
    if (!window.JSZip) throw new Error("压缩组件没有加载");
    var zip = await JSZip.loadAsync(buffer);
    var paths = Object.keys(zip.files).filter(function (path) {
      return /^ppt\/media\/.+\.(png|jpe?g)$/i.test(path) && !zip.files[path].dir;
    });
    var done = 0;
    for (var i = 0; i < paths.length; i += 1) {
      var path = paths[i];
      var entry = zip.files[path];
      try {
        var original = await entry.async("uint8array");
        if (original.length >= 40 * 1024) {
          var extension = path.split(".").pop().toLowerCase();
          var blob = new Blob([original], {
            type: extension === "png" ? "image/png" : "image/jpeg"
          });
          var compressed = await compressImage(blob, extension, maxDimension, quality);
          if (compressed.size < original.length * 0.95) {
            zip.file(path, await compressed.arrayBuffer());
          }
        }
      } catch (err) {
        // Unsupported image: keep the original.
      }
      done += 1;
      setStatus(statusEl, label + "：图片 " + done + "/" + paths.length + "…");
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
    }

    return zip.generateAsync({
      type: "blob",
      compression: "DEFLATE",
      compressionOptions: { level: 6 }
    }, function (metadata) {
      setStatus(statusEl, label + "：重新打包 " + Math.round(metadata.percent) + "%…");
    });
  }

  async function preparePptxForUpload(file, statusEl) {
    var originalSize = file.size;
    if (originalSize <= PPTX_SOFT_LIMIT) {
      return { blob: file, originalSize: originalSize, finalSize: originalSize, compressed: false, overLimit: false };
    }
    if (!window.JSZip) {
      if (originalSize > PPTX_HARD_LIMIT) {
        throw new Error("文件 " + formatBytes(originalSize) + " 超过上限");
      }
      return { blob: file, originalSize: originalSize, finalSize: originalSize, compressed: false, overLimit: true };
    }

    setStatus(statusEl, "文件 " + formatBytes(originalSize) + "，正在压缩图片…");
    var source = await file.arrayBuffer();
    var best = null;
    var passes = [
      { max: 1920, quality: 0.82, label: "压缩图片" },
      { max: 1280, quality: 0.70, label: "深度压缩" }
    ];
    for (var i = 0; i < passes.length; i += 1) {
      try {
        var candidate = await compressPptx(
          source.slice(0),
          passes[i].max,
          passes[i].quality,
          passes[i].label,
          statusEl
        );
        if (!best || candidate.size < best.size) best = candidate;
        if (best.size <= PPTX_SOFT_LIMIT) break;
      } catch (err) {
        console.warn("pptx compression failed", err);
        break;
      }
    }

    if (!best) {
      if (originalSize > PPTX_HARD_LIMIT) {
        throw new Error("压缩失败，且文件 " + formatBytes(originalSize) + " 超过上限");
      }
      best = file;
    }
    if (best.size > PPTX_HARD_LIMIT) {
      throw new Error("压缩后仍有 " + formatBytes(best.size) + "，超过 60MB 上限");
    }
    return {
      blob: best,
      originalSize: originalSize,
      finalSize: best.size,
      compressed: best.size < originalSize,
      overLimit: best.size > PPTX_SOFT_LIMIT
    };
  }

  async function uploadToDevice(id, device, file, statusEl) {
    if (state.saving) throw new Error("正在保存，请稍候再试");
    if (!/\.pptx$/i.test(file.name)) throw new Error("只接受 .pptx 文件");

    state.saving = true;
    try {
      var fresh = await fetchManifest();
      var before = fresh && fresh.generated_at ? fresh.generated_at : "";
      setStatus(statusEl, "读取 " + file.name + "…");
      var prepared = await preparePptxForUpload(file, statusEl);
      if (prepared.compressed) {
        setStatus(statusEl, "已压缩 " + formatBytes(prepared.originalSize) + " → " +
          formatBytes(prepared.finalSize) + "，正在上传…");
      } else {
        setStatus(statusEl, "正在上传 " + formatBytes(prepared.finalSize) + "…");
      }

      var buffer = await prepared.blob.arrayBuffer();
      device.deck = id;
      var config = normalizeConfig(state.config);
      await SignageAPI.putFiles([
        { path: "decks/" + id + "/deck.pptx", base64: SignageAPI.bytesToBase64(buffer) },
        { path: "config/schedule.json", base64: SignageAPI.textToBase64(JSON.stringify(config, null, 2) + "\n") }
      ], "upload deck for " + id);
      state.config = config;
      state.dirty = false;
      updateSaveLabel();

      var result = await waitForPublish(before, id, statusEl);
      var notes = [];
      if (prepared.compressed) {
        notes.push("已从 " + formatBytes(prepared.originalSize) + " 压缩到 " + formatBytes(prepared.finalSize));
      }
      setStatus(
        statusEl,
        "已上线，用时 " + result.seconds + " 秒。电视正在自动刷新。" + (notes.length ? " " + notes.join("；") + "。" : ""),
        "ok"
      );
      render();
      setGlobal("「" + (device.name || id) + "」的新内容已上线，用时 " + result.seconds + " 秒。", "ok");
    } finally {
      state.saving = false;
    }
  }

  async function savePassword() {
    if (!state.token) throw new Error("登录已失效，请重新登录");
    var username = $("new-username").value.trim();
    var password = $("new-password").value;
    var password2 = $("new-password2").value;
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]{1,40}$/.test(username)) {
      throw new Error("用户名只能用中文/字母/数字/._-，最多 40 字");
    }
    if (password.length < 10) throw new Error("密码至少 10 位");
    if (password !== password2) throw new Error("两次密码不一致");

    var auth = await SignageAuth.encryptToken(state.token, username, password, { mustChange: false });
    var base64 = SignageAPI.textToBase64(JSON.stringify(auth, null, 2) + "\n");
    await SignageAPI.putFile("pages/auth.json", base64, "update admin login");

    try {
      SignageAPI.configure({ repo: OUTPUT_REPO });
      await SignageAPI.putFile("auth.json", base64, "update admin login");
    } catch (err) {
      /* optional */
    } finally {
      SignageAPI.configure({ repo: REPO });
    }

    state.auth = auth;
    state.user = username;
    sessionStorage.setItem("signage_user", username);
    $("whoami").textContent = "账号: " + username;
    $("auth-warning").classList.add("hidden");
    $("new-password").value = "";
    $("new-password2").value = "";
    setStatus($("password-status"), "已保存，新密码已生效。", "ok");
  }

  // apk.json 由 scripts/publish-apk.sh 生成，文件名带版本日期，
  // 这样每次下载下来的包不会都叫 SignagePlayer.apk 分不清新旧。
  function initApkLink() {
    var link = $("apk-link");
    if (!link) return;
    fetch(PAGES + "apk.json", { cache: "no-store" })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (info) {
        if (!info || !info.file) return;
        link.href = PAGES + info.file;
        link.setAttribute("download", info.file);
        var tag = [];
        if (info.version) tag.push("v" + info.version);
        if (info.date) tag.push(info.date);
        if (tag.length) link.textContent = "下载安卓 APK（" + tag.join(" · ") + "）";
      })
      .catch(function () { /* 取不到就保持固定别名 SignagePlayer.apk */ });
  }

  function bind() {
    initApkLink();
    $("login-form").addEventListener("submit", async function (event) {
      event.preventDefault();
      $("login-error").textContent = "";
      $("login-button").disabled = true;
      try {
        await login();
      } catch (err) {
        showLogin(err.message);
      } finally {
        $("login-button").disabled = false;
      }
    });

    $("logout").addEventListener("click", function () {
      if (state.statusClient) state.statusClient.close();
      state.statusClient = null;
      state.token = "";
      state.user = "";
      state.auth = null;
      state.live = {};
      sessionStorage.removeItem("signage_gh_token");
      sessionStorage.removeItem("signage_user");
      SignageAPI.configure({ token: "" });
      showLogin("");
    });

    $("refresh").addEventListener("click", refresh);
    $("save-all").addEventListener("click", async function () {
      this.disabled = true;
      try {
        await saveConfig($("devices-status"));
      } catch (err) {
        setStatus($("devices-status"), "失败：" + err.message, "error");
      } finally {
        this.disabled = false;
      }
    });

    $("add-device").addEventListener("click", openAddDevice);
    $("quick-add").addEventListener("click", async function () {
      this.disabled = true;
      try { await quickAdd(); } catch (err) { setStatus($("quick-status"), "失败：" + err.message, "error"); }
      finally { this.disabled = false; }
    });
    $("quick-code").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        $("quick-add").click();
      }
    });
    $("expand-all").addEventListener("click", function () {
      Object.keys(state.config.devices).forEach(function (id) {
        ensureExpanded(id).settings = true;
      });
      render();
    });
    $("collapse-all").addEventListener("click", function () {
      Object.keys(state.config.devices).forEach(function (id) {
        ensureExpanded(id).settings = false;
      });
      render();
    });
    $("cancel-device").addEventListener("click", function () {
      $("add-modal").classList.add("hidden");
    });
    $("create-device").addEventListener("click", async function () {
      $("new-device-error").textContent = "";
      try { await createDevice(); } catch (err) { $("new-device-error").textContent = err.message; }
    });

    $("show-password").addEventListener("click", function () {
      $("password-panel").classList.toggle("hidden");
      $("new-username").value = state.user || $("username").value;
      $("new-password").value = "";
      $("new-password2").value = "";
    });
    $("save-password").addEventListener("click", async function () {
      this.disabled = true;
      try { await savePassword(); } catch (err) { setStatus($("password-status"), "失败：" + err.message, "error"); }
      finally { this.disabled = false; }
    });

    $("preview-close").addEventListener("click", closePreview);
    $("preview-prev").addEventListener("click", function () { previewNext(-1); });
    $("preview-next").addEventListener("click", function () { previewNext(1); });
    $("preview-play").addEventListener("click", function () {
      if (!state.preview) return;
      state.preview.playing = !state.preview.playing;
      this.textContent = state.preview.playing ? "暂停" : "播放";
      if (state.preview.playing) startPreviewTimer();
      else clearPreviewTimer();
    });
    $("preview-modal").addEventListener("click", function (event) {
      if (event.target === this) closePreview();
    });
    $("add-modal").addEventListener("click", function (event) {
      if (event.target === this) this.classList.add("hidden");
    });

    document.addEventListener("keydown", function (event) {
      if (state.preview) {
        if (event.key === "Escape") closePreview();
        else if (event.key === "ArrowLeft") previewNext(-1);
        else if (event.key === "ArrowRight") previewNext(1);
        else if (event.key === " ") {
          event.preventDefault();
          $("preview-play").click();
        }
        return;
      }
      if (event.key === "Escape") {
        $("add-modal").classList.add("hidden");
      }
    });

    window.addEventListener("beforeunload", function (event) {
      if (!state.dirty) return;
      event.preventDefault();
      event.returnValue = "";
    });

    setInterval(paintAll, 1000);
  }

  async function init() {
    bind();
    state.auth = await loadAuth(false);
    if (!state.token) {
      showLogin("");
      return;
    }
    SignageAPI.configure({ token: state.token, repo: REPO, branch: BRANCH });
    try {
      await loadApp();
      showApp();
      startLive();
      $("whoami").textContent = "账号: " + (state.user || "已登录");
      $("new-username").value = state.user || "";
      $("auth-warning").classList.toggle("hidden", !(state.auth && state.auth.must_change));
      $("login").classList.add("hidden");
    } catch (err) {
      state.token = "";
      sessionStorage.removeItem("signage_gh_token");
      showLogin("登录已失效：" + err.message);
    }
  }

  window.SignagePptx = {
    prepare: preparePptxForUpload,
    compress: compressPptx,
    formatBytes: formatBytes
  };

  init();
})();
