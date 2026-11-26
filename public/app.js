// ============================================================
// Fonctions partagées entre host.html, vote.html et index.html
// ============================================================

class VoteSocket {
  constructor(code) {
    this.code = code;
    this.ws = null;
    this.listeners = new Map();
    this.pendingAcks = new Map();
    this.nextId = 1;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.permanentlyClosed = false;
    this.connect();
  }

  on(event, fn) {
    if (typeof fn !== "function") return;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
  }

  off(event, fn) {
    this.listeners.get(event)?.delete(fn);
  }

  _dispatch(event, ...args) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(...args);
      } catch (err) {
        console.error("VoteSocket listener error", event, err);
      }
    }
  }

  _clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _failPendingAcks(errorMsg) {
    for (const [, entry] of this.pendingAcks) {
      clearTimeout(entry.timer);
      try {
        entry.ack({ ok: false, error: errorMsg });
      } catch (_) {}
    }
    this.pendingAcks.clear();
  }

  connect() {
    if (this.permanentlyClosed || !this.code) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws/${encodeURIComponent(this.code)}`;

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (_) {
      this._dispatch("connect_error");
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this._clearHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          try {
            this.ws.send("ping");
          } catch (_) {}
        }
      }, 25000);
      this._dispatch("connect");
    };

    ws.onmessage = (evt) => {
      if (evt.data === "pong") return;
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch (_) {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.ack !== undefined && msg.ack !== null) {
        const entry = this.pendingAcks.get(msg.ack);
        if (entry) {
          this.pendingAcks.delete(msg.ack);
          clearTimeout(entry.timer);
          entry.ack(msg.data);
        }
        return;
      }

      if (msg.event) {
        if (msg.event === "session-closed") {
          this.permanentlyClosed = true;
          this._clearHeartbeat();
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
        }
        this._dispatch(msg.event, msg.data);
      }
    };

    ws.onerror = () => {
      if (!this.permanentlyClosed) {
        this._dispatch("connect_error");
      }
    };

    ws.onclose = () => {
      this._clearHeartbeat();
      this._failPendingAcks("Connexion interrompue");
      if (!this.permanentlyClosed) {
        this._dispatch("disconnect", "transport close");
        this._scheduleReconnect();
      }
    };
  }

  _scheduleReconnect() {
    if (this.permanentlyClosed || this.reconnectTimer) return;
    const base = Math.min(5000, 500 * Math.pow(2, this.reconnectAttempt));
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, base + jitter);
  }

  emit(event, payload, ack) {
    const cb = typeof ack === "function" ? ack : null;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (cb) cb({ ok: false, error: "Connexion interrompue" });
      return;
    }

    const msg = { event, data: payload || {} };
    if (cb) {
      const id = this.nextId++;
      msg.id = id;
      const timer = setTimeout(() => {
        if (this.pendingAcks.has(id)) {
          this.pendingAcks.delete(id);
          cb({ ok: false, error: "Délai d'attente dépassé" });
        }
      }, 10000);
      this.pendingAcks.set(id, { ack: cb, timer });
    }

    try {
      this.ws.send(JSON.stringify(msg));
    } catch (_) {
      if (msg.id !== undefined) {
        const entry = this.pendingAcks.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingAcks.delete(msg.id);
        }
      }
      if (cb) cb({ ok: false, error: "Erreur d'envoi WebSocket" });
    }
  }
}

let _socket;
function getSocket(code) {
  const targetCode = (code || getSessionCodeFromLocation() || "").trim().toUpperCase();
  if (!_socket && targetCode) {
    _socket = new VoteSocket(targetCode);
    setupConnectionMonitor(_socket);
  }
  return _socket;
}

function setupConnectionMonitor(socket) {
  let banner = null;
  function getBanner() {
    if (!banner) {
      banner = document.createElement("div");
      banner.className = "connection-banner";
      banner.textContent = "Connexion interrompue… reconnexion en cours";
      document.body.appendChild(banner);
    }
    return banner;
  }
  socket.on("disconnect", (reason) => {
    if (reason !== "io client disconnect") {
      getBanner().classList.add("visible");
    }
  });
  socket.on("connect", () => {
    if (banner) banner.classList.remove("visible");
  });
  socket.on("connect_error", () => {
    getBanner().classList.add("visible");
  });
}

// Identifiant anonyme et persistant du votant, propre à ce navigateur
function getVoterId() {
  let id = localStorage.getItem("voter_id");
  if (!id || typeof id !== "string" || id.length < 8 || id.length > 64) {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      id = crypto.randomUUID();
    } else if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    } else {
      id = "voter_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
    }
    try {
      localStorage.setItem("voter_id", id);
    } catch (_) {}
  }
  return id;
}

// Lien court : https://ton-domaine/CODE
function voteUrlForCode(code) {
  return window.location.origin + "/" + code;
}

const RESERVED_PATH_NAMES = ["", "index.html", "vote.html", "host.html", "404.html", "confidentialite.html"];

function getSessionCodeFromLocation() {
  const fromQuery = new URLSearchParams(window.location.search).get("s");
  if (fromQuery) {
    const clean = fromQuery.trim().toUpperCase();
    return /^[A-Z0-9]{4,10}$/.test(clean) ? clean : null;
  }

  const segment = window.location.pathname.split("/").filter(Boolean).pop() || "";
  if (!RESERVED_PATH_NAMES.includes(segment.toLowerCase())) {
    const clean = segment.trim().toUpperCase();
    return /^[A-Z0-9]{4,10}$/.test(clean) ? clean : null;
  }
  return null;
}

// created_at + 48h, au format "JJ.MM.AAAA à HH:MM"
function formatExpiryDate(session) {
  if (!session || !session.created_at) return null;
  const created = new Date(session.created_at);
  const expiry = new Date(created.getTime() + 48 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(expiry.getDate())}.${pad(expiry.getMonth() + 1)}.${expiry.getFullYear()} à ${pad(expiry.getHours())}:${pad(expiry.getMinutes())}`;
}

function tallyCounts(votes) {
  const counts = { pour: 0, contre: 0, abstention: 0 };
  for (const v of votes) {
    if (counts[v.choice] !== undefined) counts[v.choice]++;
  }
  return counts;
}
