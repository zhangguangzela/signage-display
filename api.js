(function () {
  "use strict";

  var token = "";
  var repo = "";
  var branch = "main";

  function configure(options) {
    options = options || {};
    if (typeof options.token === "string") token = options.token;
    if (typeof options.repo === "string") repo = options.repo;
    if (typeof options.branch === "string") branch = options.branch;
  }

  function repoPath(path) {
    return String(path).split("/").map(encodeURIComponent).join("/");
  }

  // 首页/开盖后网络可能还没恢复，一次 fetch 失败不应让登录或刷新直接报错。
  // 只对只读请求（GET/HEAD）做短重试；写请求不重放，避免重复提交。
  var READ_RETRY_DELAYS = [500, 1500, 3000];

  function isTransientNetworkError(err) {
    if (err && err.status) return false;
    var name = String((err && err.name) || "");
    var message = String((err && err.message) || err || "");
    if (name === "AbortError") return true;
    return /failed to fetch|networkerror|load failed|fetch failed|network request failed|network connection lost/i.test(message);
  }

  async function gh(path, options) {
    options = options || {};
    var method = String(options.method || "GET").toUpperCase();
    var readOnly = method === "GET" || method === "HEAD";
    var headers = Object.assign({
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    }, options.headers || {});
    if (token) headers.Authorization = "Bearer " + token;
    var attempts = readOnly ? READ_RETRY_DELAYS.length + 1 : 1;
    var lastError = null;
    for (var attempt = 0; attempt < attempts; attempt += 1) {
      var controller = null;
      var timer = null;
      var request = Object.assign({}, options, { headers: headers, cache: "no-store" });
      if (readOnly && typeof AbortController !== "undefined") {
        controller = new AbortController();
        request.signal = controller.signal;
        timer = setTimeout(function () { controller.abort(); }, 20000);
      }
      try {
        var response = await fetch("https://api.github.com" + path, request);
        var data = null;
        var text = await response.text();
        if (timer) clearTimeout(timer);
        if (text) {
          try { data = JSON.parse(text); } catch (err) { data = text; }
        }
        if (!response.ok) {
          var message = data && data.message ? data.message : ("HTTP " + response.status);
          var error = new Error(message);
          error.status = response.status;
          throw error;
        }
        return data;
      } catch (err) {
        if (timer) clearTimeout(timer);
        lastError = err;
        if (!readOnly || !isTransientNetworkError(err) || attempt === attempts - 1) throw err;
        await new Promise(function (resolve) { setTimeout(resolve, READ_RETRY_DELAYS[attempt]); });
      }
    }
    throw lastError;
  }

  async function getFile(path) {
    try {
      var data = await gh("/repos/" + repo + "/contents/" + repoPath(path) + "?ref=" + encodeURIComponent(branch));
      if (Array.isArray(data)) return data;
      if (!data || !data.content) return data;
      var binary = atob(String(data.content).replace(/\s/g, ""));
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return { sha: data.sha, text: new TextDecoder().decode(bytes) };
    } catch (err) {
      if (err.status === 404 || String(err.message).toLowerCase().includes("not found")) return null;
      throw err;
    }
  }

  async function putFile(path, base64, message) {
    var existing = null;
    try { existing = await getFile(path); } catch (err) { existing = null; }
    if (existing && Array.isArray(existing)) throw new Error(path + " 是目录，不能写入文件");
    var body = {
      message: message,
      content: base64,
      branch: branch
    };
    if (existing && existing.sha) body.sha = existing.sha;
    return gh("/repos/" + repo + "/contents/" + repoPath(path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  async function putFiles(files, message) {
    // One commit for several files: the deck and config land together, which
    // avoids a second build and a cancelled workflow run.
    var ref = await gh("/repos/" + repo + "/git/ref/heads/" + branch);
    var headSha = ref && ref.object ? ref.object.sha : ref && ref.sha;
    if (!headSha) throw new Error("读不到当前版本");
    var head = await gh("/repos/" + repo + "/git/commits/" + headSha);
    var parentTree = head && head.tree ? head.tree.sha : "";
    var entries = [];
    for (var i = 0; i < files.length; i += 1) {
      var blob = await gh("/repos/" + repo + "/git/blobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: files[i].base64, encoding: "base64" })
      });
      if (!blob || !blob.sha) throw new Error("写入 " + files[i].path + " 失败");
      entries.push({ path: files[i].path, mode: "100644", type: "blob", sha: blob.sha });
    }
    var tree = await gh("/repos/" + repo + "/git/trees", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_tree: parentTree, tree: entries })
    });
    var commit = await gh("/repos/" + repo + "/git/commits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: message || "update files",
        tree: tree.sha,
        parents: [headSha]
      })
    });
    await gh("/repos/" + repo + "/git/refs/heads/" + branch, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sha: commit.sha, force: false })
    });
    return commit;
  }

  function bytesToBase64(buffer) {
    var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    return window.SignageAuth.b64encode(bytes);
  }

  function textToBase64(text) {
    return bytesToBase64(new TextEncoder().encode(String(text)));
  }

  window.SignageAPI = {
    configure: configure,
    gh: gh,
    getFile: getFile,
    putFile: putFile,
    putFiles: putFiles,
    bytesToBase64: bytesToBase64,
    textToBase64: textToBase64,
    repoPath: repoPath,
    get repo() { return repo; },
    get branch() { return branch; }
  };
})();
