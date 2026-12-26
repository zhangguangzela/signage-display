(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var repo = "zhangguangzela/signage-serverless";
  var branch = "main";

  function setStatus(el, text, cls) {
    el.textContent = text;
    el.className = "status " + (cls || "");
  }

  async function fetchAuth() {
    try {
      var response = await fetch("auth.json?ts=" + Date.now(), { cache: "no-store" });
      if (!response.ok) return null;
      return await response.json();
    } catch (err) {
      return null;
    }
  }

  async function init() {
    var auth = await fetchAuth();
    if (auth && auth.username) {
      $("username").value = auth.username;
      setStatus($("auth-state"), "已存在后台账号：" + auth.username + "。继续保存会覆盖原账号和密码。", "");
    } else {
      setStatus($("auth-state"), "还没有设置后台账号。填一次下面的内容即可。", "");
    }
  }

  async function save() {
    var pat = $("pat").value.trim();
    var username = $("username").value.trim();
    var password = $("password").value;
    var password2 = $("password2").value;

    if (!pat) throw new Error("请填管理员密钥");
    if (!username) throw new Error("请填用户名");
    if (password.length < 10) throw new Error("密码至少 10 位");
    if (password !== password2) throw new Error("两次密码不一致");
    if (!/^[A-Za-z0-9_.\-\u4e00-\u9fff]{1,40}$/.test(username)) {
      throw new Error("用户名只能用中文/字母/数字/._-，最多 40 字");
    }

    setStatus($("status"), "正在验证密钥…");
    SignageAPI.configure({ token: pat, repo: repo, branch: branch });
    await SignageAPI.gh("/user");
    var info = await SignageAPI.gh("/repos/" + repo);
    if (info && info.permissions && info.permissions.push === false) {
      throw new Error("这个密钥没有写入权限，请找系统管理员要一个新的");
    }

    setStatus($("status"), "正在保存登录设置…");
    var auth = await SignageAuth.encryptToken(pat, username, password, { mustChange: false });
    var text = JSON.stringify(auth, null, 2) + "\n";
    await SignageAPI.putFile("pages/auth.json", SignageAPI.textToBase64(text), "set admin login");

    $("pat").value = "";
    $("password").value = "";
    $("password2").value = "";
    setStatus(
      $("status"),
      "已保存。通常 1 分钟内生效，之后用新的用户名和密码登录。",
      "ok"
    );
  }

  $("save").addEventListener("click", async function () {
    var button = $("save");
    button.disabled = true;
    try {
      await save();
    } catch (err) {
      setStatus($("status"), "失败：" + err.message, "error");
    } finally {
      button.disabled = false;
    }
  });

  init();
})();
