(function () {
  "use strict";

  var ITERATIONS = 310000;
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function b64encode(value) {
    var bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    var binary = "";
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function b64decode(text) {
    var binary = atob(String(text || "").replace(/\s/g, ""));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function subtle() {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("浏览器不支持加密，请用 HTTPS 打开本页");
    }
    return window.crypto.subtle;
  }

  async function deriveKey(password, salt, iterations) {
    var api = subtle();
    var base = await api.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return api.deriveKey(
      { name: "PBKDF2", salt: salt, iterations: iterations || ITERATIONS, hash: "SHA-256" },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptToken(token, username, password, options) {
    options = options || {};
    var salt = window.crypto.getRandomValues(new Uint8Array(16));
    var iv = window.crypto.getRandomValues(new Uint8Array(12));
    var key = await deriveKey(password, salt, ITERATIONS);
    var encrypted = await subtle().encrypt(
      { name: "AES-GCM", iv: iv },
      key,
      encoder.encode(token)
    );
    return {
      version: 1,
      username: String(username || "").trim(),
      salt: b64encode(salt),
      iterations: ITERATIONS,
      iv: b64encode(iv),
      ciphertext: b64encode(encrypted),
      created_at: new Date().toISOString(),
      must_change: options.mustChange === true
    };
  }

  async function decryptToken(auth, username, password) {
    if (!auth || !auth.ciphertext || !auth.salt || !auth.iv) {
      throw new Error("后台还没有设置登录账号");
    }
    if (String(auth.username || "") !== String(username || "").trim()) {
      throw new Error("用户名或密码错误");
    }
    var key = await deriveKey(password, b64decode(auth.salt), Number(auth.iterations) || ITERATIONS);
    var plain;
    try {
      plain = await subtle().decrypt(
        { name: "AES-GCM", iv: b64decode(auth.iv) },
        key,
        b64decode(auth.ciphertext)
      );
    } catch (err) {
      throw new Error("用户名或密码错误");
    }
    return decoder.decode(plain);
  }

  window.SignageAuth = {
    encryptToken: encryptToken,
    decryptToken: decryptToken,
    b64encode: b64encode,
    b64decode: b64decode,
    iterations: ITERATIONS
  };
})();
