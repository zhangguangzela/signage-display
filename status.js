(function () {
  "use strict";

  // Realtime status channel shared by the player and the admin page.
  // A public MQTT broker relays small retained JSON messages; nothing
  // sensitive travels over it (device id, current page, heartbeat only).
  var HOSTS = [
    "wss://broker.emqx.io:8084/mqtt",
    "wss://broker-cn.emqx.io:8084/mqtt"
  ];
  var ROOT = "nhkj/signage/v3";
  var CHANNEL = "c7f19a2d";

  function stateTopic(deviceId) {
    return ROOT + "/" + CHANNEL + "/" + deviceId + "/state";
  }

  function commandTopic(deviceId) {
    return ROOT + "/" + CHANNEL + "/" + deviceId + "/cmd";
  }

  function broadcastTopic(kind) {
    return ROOT + "/" + CHANNEL + "/_all/" + kind;
  }

  function allStatesTopic() {
    return ROOT + "/" + CHANNEL + "/+/state";
  }

  function randomId(prefix) {
    var alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
    var text = "";
    for (var i = 0; i < 6; i += 1) {
      text += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
    }
    return (prefix || "c") + "-" + text;
  }

  function available() {
    return typeof window.mqtt !== "undefined" && window.mqtt && window.mqtt.connect;
  }

  function connect(options) {
    options = options || {};
    var client = null;
    var connected = false;
    var stopped = false;
    var hostIndex = 0;
    var retryTimer = null;
    var statusCb = options.onStatus || function () {};
    var messageCb = options.onMessage || function () {};
    var connectCb = options.onConnect || function () {};
    var subscribeTopics = options.subscribe || [];

    function emit(status) {
      try { statusCb(status); } catch (err) {}
    }

    function scheduleRetry() {
      if (stopped) return;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(open, 3000);
    }

    function open() {
      if (stopped) return;
      if (!available()) {
        emit("unavailable");
        scheduleRetry();
        return;
      }
      var url = HOSTS[hostIndex % HOSTS.length];
      emit(connected ? "offline" : "connecting");
      var settings = {
        clientId: options.clientId || randomId("client"),
        clean: true,
        keepalive: 30,
        connectTimeout: 8000,
        reconnectPeriod: 0,
        resubscribe: false
      };
      if (options.will) {
        settings.will = {
          topic: options.will.topic,
          payload: typeof options.will.payload === "string"
            ? options.will.payload
            : JSON.stringify(options.will.payload),
          qos: options.will.qos || 0,
          retain: options.will.retain !== false
        };
      }

      var candidate;
      try {
        candidate = window.mqtt.connect(url, settings);
      } catch (err) {
        hostIndex += 1;
        emit("offline");
        scheduleRetry();
        return;
      }
      client = candidate;
      var hadError = false;

      candidate.on("connect", function () {
        if (stopped) return;
        connected = true;
        hadError = false;
        clearTimeout(retryTimer);
        retryTimer = null;
        emit("connected");
        if (subscribeTopics.length) {
          candidate.subscribe(subscribeTopics, { qos: 0 });
        }
        try { connectCb(); } catch (err) {}
      });

      candidate.on("message", function (topic, payload) {
        var data = null;
        var text = "";
        try { text = payload.toString("utf8"); } catch (err) { text = String(payload); }
        try { data = JSON.parse(text); } catch (err) { data = null; }
        try { messageCb(topic, data, text); } catch (err) {}
      });

      candidate.on("error", function () {
        hadError = true;
      });

      candidate.on("close", function () {
        connected = false;
        emit("offline");
        if (!hadError) hostIndex += 1;
        else hostIndex += 1;
        scheduleRetry();
      });
    }

    function publish(topic, payload, retain) {
      if (!client || !connected) return false;
      try {
        client.publish(topic, JSON.stringify(payload), { qos: 0, retain: !!retain });
        return true;
      } catch (err) {
        return false;
      }
    }

    function close() {
      stopped = true;
      clearTimeout(retryTimer);
      if (client) {
        try { client.end(true); } catch (err) {}
      }
      client = null;
      connected = false;
    }

    function isConnected() {
      return connected;
    }

    open();

    return {
      publish: publish,
      close: close,
      connected: isConnected,
      topics: {
        state: stateTopic,
        command: commandTopic,
        broadcast: broadcastTopic,
        allStates: allStatesTopic
      }
    };
  }

  window.SignageStatus = {
    connect: connect,
    available: available,
    stateTopic: stateTopic,
    commandTopic: commandTopic,
    broadcastTopic: broadcastTopic,
    allStatesTopic: allStatesTopic,
    randomId: randomId
  };
})();
