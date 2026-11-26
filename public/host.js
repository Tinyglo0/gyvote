const params = new URLSearchParams(window.location.search);
const rawCode = params.get("s");
const urlCode = rawCode ? rawCode.trim().toUpperCase() : null;
const urlSecret = params.get("t");

let storedCode = null;
try {
  storedCode = sessionStorage.getItem("host_active_code");
} catch (_) {}

const code = urlCode || storedCode;

if (urlCode) {
  try {
    sessionStorage.setItem("host_active_code", urlCode);
  } catch (_) {}
}

if (code && urlSecret) {
  try {
    sessionStorage.setItem(`host_secret_${code}`, urlSecret);
  } catch (_) {}
}

if (params.has("s") || params.has("t")) {
  params.delete("s");
  params.delete("t");
  const cleanQuery = params.toString();
  const cleanUrl = window.location.pathname + (cleanQuery ? `?${cleanQuery}` : "");
  window.history.replaceState({}, "", cleanUrl);
}

let storedSecret = null;
if (code) {
  try {
    storedSecret = sessionStorage.getItem(`host_secret_${code}`);
  } catch (_) {}
}
const hostSecret = urlSecret || storedSecret;
const app = document.getElementById("app");
const socket = (code && hostSecret) ? getSocket(code) : null;

let session = null;
let counts = { pour: 0, contre: 0, abstention: 0 };
let total = 0;
let onlineCount = 0;
let history = [];

const DEFAULT_VOTE_SECONDS = 15;
const SHOW_TIMER_SECONDS = false; // Passer à true si souhaité pour réafficher le décompte chiffré en secondes
let countdownDeadline = null;
let countdownDuration = null;
let countdownInterval = null;
let autoStopInProgress = false;
let presentationMode = false;
let isPresModalOpen = false;

function statusLabel(s) {
  return { idle: "En attente", voting: "Vote en cours", prolonged: "Vote en cours", stopped: "Vote clos", results: "Résultats affichés" }[s] || s;
}

let isQrModalOpen = false;
let isDrawerOpen = false;
let shellRenderedForCode = null;

function buildActionButtons(status, totalVotes) {
  if (status === "idle") {
    return `
      <button id="startBtn">Démarrer les votes (15s)</button>
      <button id="extendBtn" class="secondary">Démarrer sans limite de temps</button>
    `;
  }
  if (status === "voting") {
    return `
      <button id="stopBtn">Arrêter les votes</button>
      <button id="startBtn" class="secondary">Prolonger le vote de 15 secondes</button>
      <button id="extendBtn" class="secondary">Prolonger sans limite de temps</button>
    `;
  }
  if (status === "prolonged") {
    return `
      <button id="stopBtn">Arrêter les votes</button>
    `;
  }
  if (status === "stopped") {
    return `
      <button id="resultsBtn" ${totalVotes === 0 ? "disabled" : ""}>Afficher les résultats des votes</button>
      <button id="startBtn" class="secondary">Prolonger le vote de 15 secondes</button>
      <button id="extendBtn" class="secondary">Prolonger sans limite de temps</button>
      <button id="newBtn" class="secondary">Nouveau vote (même session)</button>
    `;
  }
  return `
    <button id="newBtn">Nouveau vote (même session)</button>
    <button id="startBtn" class="secondary">Prolonger le vote de 15 secondes</button>
    <button id="extendBtn" class="secondary">Prolonger sans limite de temps</button>
  `;
}

function getHostShareUrl() {
  if (!session || !session.code || !hostSecret) return null;
  const hostUrl = new URL("host.html", window.location.href);
  hostUrl.searchParams.set("s", session.code);
  hostUrl.searchParams.set("t", hostSecret);
  return hostUrl.toString();
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const input = document.createElement("input");
      input.value = text;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
      return true;
    } catch (_) {
      return false;
    }
  }
}

function updateSidePanelLockState() {
  const sideBtn = document.getElementById("sidePanelLockBtn");
  const sideIcon = document.getElementById("sidePanelLockIcon");
  const sideLabel = document.getElementById("sidePanelLockLabel");
  const sideHint = document.getElementById("sidePanelLockHint");

  const headerBtn = document.getElementById("headerLockBtn");
  const headerIcon = document.getElementById("headerLockIcon");
  const headerLabel = document.getElementById("headerLockLabel");

  if (!session) return;

  if (session.is_locked) {
    if (sideBtn) sideBtn.classList.add("locked");
    if (sideIcon) sideIcon.innerHTML = `<svg class="lucide lucide-unlock" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
    if (sideLabel) sideLabel.textContent = "Déverrouiller la session";
    if (sideHint) sideHint.textContent = "La session est verrouillée : aucun nouveau visiteur ne peut rejoindre avec le code.";

    if (headerBtn) {
      headerBtn.classList.add("locked");
      headerBtn.title = "Session verrouillée (les nouvelles personnes ne peuvent pas rejoindre — cliquer pour déverrouiller)";
    }
    if (headerIcon) headerIcon.innerHTML = `<svg class="lucide lucide-lock" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    if (headerLabel) headerLabel.textContent = "Verrouillée";
  } else {
    if (sideBtn) sideBtn.classList.remove("locked");
    if (sideIcon) sideIcon.innerHTML = `<svg class="lucide lucide-lock" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    if (sideLabel) sideLabel.textContent = "Verrouiller la session";
    if (sideHint) sideHint.textContent = "Empêche de nouveaux visiteurs de rejoindre avec le code.";

    if (headerBtn) {
      headerBtn.classList.remove("locked");
      headerBtn.title = "Verrouiller la session (empêche de nouvelles personnes de la rejoindre)";
    }
    if (headerIcon) headerIcon.innerHTML = `<svg class="lucide lucide-unlock" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
    if (headerLabel) headerLabel.textContent = "Ouverte";
  }
}

function toggleSessionLock() {
  if (!session) return;
  const newLocked = !session.is_locked;
  const sideBtn = document.getElementById("sidePanelLockBtn");
  const headerBtn = document.getElementById("headerLockBtn");
  if (sideBtn) sideBtn.disabled = true;
  if (headerBtn) headerBtn.disabled = true;

  socket.emit("toggle-lock-session", { code, hostSecret, locked: newLocked }, (res) => {
    if (sideBtn) sideBtn.disabled = false;
    if (headerBtn) headerBtn.disabled = false;
    if (!res || !res.ok) {
      alert("Erreur : " + (res?.error || "Erreur lors du verrouillage"));
      return;
    }
    session.is_locked = res.is_locked;
    updateSidePanelLockState();
    render();
  });
}

function ensureShell(url) {
  if (shellRenderedForCode === session.code && document.getElementById("mainContent")) {
    return;
  }
  shellRenderedForCode = session.code;

  app.innerHTML = `
    <button class="panel-toggle-btn" id="openPanelBtn" title="Infos Session" aria-label="Infos Session">
      <svg class="lucide lucide-menu" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="18" y2="18"/></svg>
      <span class="panel-toggle-label">Infos Session</span>
    </button>

    <button class="header-lock-btn" id="headerLockBtn" title="Verrouiller la session (empêche de nouvelles personnes de la rejoindre)" aria-label="Verrouillage session">
      <span id="headerLockIcon"></span>
      <span id="headerLockLabel" class="header-lock-label"></span>
    </button>

    <div class="side-panel ${isDrawerOpen ? 'open' : ''}" id="sidePanel">
      <button class="panel-close-btn" id="closePanelBtn" aria-label="Fermer"><svg class="lucide lucide-x" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      <h3 style="margin-bottom: 16px; color: var(--navy-2); text-align: center;">Rejoindre</h3>
      <div class="code-display" style="padding: 0 0 10px 0;">${session.code}</div>
      <div class="qrcode-wrap" id="qrClickable" title="Agrandir le QR code" style="cursor: zoom-in;"><div id="qrcode"></div></div>
      <div class="url-copy-row" id="copyUrlBtn" title="Cliquer pour copier le lien" role="button" tabindex="0">
        <span class="url-copy-text">${url}</span>
        <span class="url-copy-action" id="copyIconWrap">
          <svg class="lucide lucide-copy" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
        </span>
      </div>
      <div class="copy-badge" id="copyBadge">Copié !</div>
      <p class="hint">Les participants scannent ce QR code ou saisissent le code sur ${window.location.origin}</p>

      <div style="border-top: 1px solid var(--rule); margin: 20px 0 16px; padding-top: 16px; width: 100%;">
        <h4 style="margin: 0 0 10px 0; color: var(--navy-2); text-align: center; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em;">Co-organisation</h4>
        <button id="copyHostUrlBtn" class="secondary" style="width: 100%; font-size: 13px; padding: 9px 12px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; gap: 6px;">
          <svg class="lucide lucide-key" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3"/></svg>
          <span id="copyHostBtnLabel">Copier le lien organisateur</span>
        </button>
        <div class="copy-badge" id="copyHostBadge">Lien organisateur copié !</div>
        <p class="hint" style="font-size: 11px; margin: 0; text-align: center; line-height: 1.4;">Donne le contrôle complet de la séance. Ne pas projeter ce lien.</p>
      </div>

      <div style="border-top: 1px solid var(--rule); margin: 20px 0 16px; padding-top: 16px; width: 100%;">
        <h4 style="margin: 0 0 10px 0; color: var(--navy-2); text-align: center; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em;">Accès séance</h4>
        <button id="sidePanelLockBtn" class="secondary" style="width: 100%; font-size: 13px; padding: 9px 12px; margin-bottom: 6px; display: flex; align-items: center; justify-content: center; gap: 6px;">
          <span id="sidePanelLockIcon"></span>
          <span id="sidePanelLockLabel">Verrouiller la session</span>
        </button>
        <p id="sidePanelLockHint" class="hint" style="font-size: 11px; margin: 0; text-align: center; line-height: 1.4;">Empêche de nouveaux visiteurs de rejoindre avec le code.</p>
      </div>
    </div>

    <div class="layout-container">
      <div class="main-content" id="mainContent"></div>
    </div>

    <div id="qrModal" class="modal-overlay" style="display: ${isQrModalOpen ? 'flex' : 'none'};">
      <div class="modal-content">
        <span class="modal-close" id="qrModalClose" title="Fermer"><svg class="lucide lucide-x" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></span>
        <div class="code-display" style="font-size: 54px; margin-bottom: 20px;">${session.code}</div>
        <div id="qrcode-large"></div>
        <div class="url-copy-text" style="font-size: 18px; margin-top: 20px;">${url}</div>
      </div>
    </div>

    <div id="presModal" class="modal-overlay" style="display: ${isPresModalOpen ? 'flex' : 'none'};">
      <div class="modal-content pres-modal-content">
        <span class="modal-close" id="presModalClose" title="Fermer (Échap)"><svg class="lucide lucide-x" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></span>
        <div id="presModalBody"></div>
      </div>
    </div>
  `;

  new QRCode(document.getElementById("qrcode"), {
    text: url, width: 180, height: 180, colorDark: "#1c2321", colorLight: "#ffffff",
  });
  new QRCode(document.getElementById("qrcode-large"), {
    text: url, width: 400, height: 400, colorDark: "#1c2321", colorLight: "#ffffff",
  });

  const copyBtn = document.getElementById("copyUrlBtn");
  const copyIconWrap = document.getElementById("copyIconWrap");
  const copyBadge = document.getElementById("copyBadge");
  const copyIconSvg = `<svg class="lucide lucide-copy" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
  const checkIconSvg = `<svg class="lucide lucide-check" style="color:var(--pour);" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

  if (copyBtn) {
    const triggerCopy = async () => {
      await copyToClipboard(url);
      if (copyIconWrap) copyIconWrap.innerHTML = checkIconSvg;
      if (copyBadge) copyBadge.classList.add("visible");
      setTimeout(() => {
        if (copyIconWrap) copyIconWrap.innerHTML = copyIconSvg;
        if (copyBadge) copyBadge.classList.remove("visible");
      }, 1800);
    };
    copyBtn.onclick = triggerCopy;
    copyBtn.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        triggerCopy();
      }
    };
  }

  const copyHostBtn = document.getElementById("copyHostUrlBtn");
  const copyHostBadge = document.getElementById("copyHostBadge");
  const copyHostBtnLabel = document.getElementById("copyHostBtnLabel");
  if (copyHostBtn) {
    copyHostBtn.onclick = async () => {
      const hostUrl = getHostShareUrl();
      if (!hostUrl) return;
      const ok = await copyToClipboard(hostUrl);
      if (ok) {
        if (copyHostBadge) copyHostBadge.classList.add("visible");
        if (copyHostBtnLabel) copyHostBtnLabel.textContent = "Copié !";
        setTimeout(() => {
          if (copyHostBadge) copyHostBadge.classList.remove("visible");
          if (copyHostBtnLabel) copyHostBtnLabel.textContent = "Copier le lien organisateur";
        }, 1800);
      }
    };
  }

  const sideLockBtn = document.getElementById("sidePanelLockBtn");
  if (sideLockBtn) {
    sideLockBtn.onclick = toggleSessionLock;
  }
  const headerLockBtn = document.getElementById("headerLockBtn");
  if (headerLockBtn) {
    headerLockBtn.onclick = toggleSessionLock;
  }
  updateSidePanelLockState();

  document.getElementById("openPanelBtn").onclick = () => {
    isDrawerOpen = true;
    document.getElementById("sidePanel").classList.add("open");
  };
  document.getElementById("closePanelBtn").onclick = () => {
    isDrawerOpen = false;
    document.getElementById("sidePanel").classList.remove("open");
  };

  document.addEventListener("click", (e) => {
    if (!isDrawerOpen) return;
    const panel = document.getElementById("sidePanel");
    const openBtn = document.getElementById("openPanelBtn");
    if (panel && !panel.contains(e.target) && openBtn && !openBtn.contains(e.target)) {
      isDrawerOpen = false;
      panel.classList.remove("open");
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (isQrModalOpen) {
        isQrModalOpen = false;
        const m = document.getElementById("qrModal");
        if (m) m.style.display = "none";
        return;
      }
      if (isPresModalOpen) {
        closePresModal();
        return;
      }
      if (isDrawerOpen) {
        closeDrawer();
        return;
      }
    }
  });

  const qrModal = document.getElementById("qrModal");
  document.getElementById("qrClickable").onclick = () => {
    isQrModalOpen = true;
    qrModal.style.display = "flex";
  };
  document.getElementById("qrModalClose").onclick = () => {
    isQrModalOpen = false;
    qrModal.style.display = "none";
  };
  qrModal.onclick = (e) => {
    if (e.target === qrModal) {
      isQrModalOpen = false;
      qrModal.style.display = "none";
    }
  };

  const presModal = document.getElementById("presModal");
  document.getElementById("presModalClose").onclick = closePresModal;
  presModal.onclick = (e) => {
    if (e.target === presModal) {
      closePresModal();
    }
  };
}

function closePresModal() {
  isPresModalOpen = false;
  const m = document.getElementById("presModal");
  if (m) m.style.display = "none";
}

function openPresModal() {
  isPresModalOpen = true;
  const m = document.getElementById("presModal");
  if (m) m.style.display = "flex";
  updatePresModalContent();
}

function closeDrawer() {
  if (isDrawerOpen) {
    isDrawerOpen = false;
    const panel = document.getElementById("sidePanel");
    if (panel) panel.classList.remove("open");
  }
}

function updatePresModalContent() {
  const body = document.getElementById("presModalBody");
  if (!body || !session) return;

  if (session.status === "results") {
    let verdict = "Égalité";
    let verdictClass = "";
    if (counts.pour > counts.contre) { verdict = "Résultat : Pour"; verdictClass = "pour"; }
    else if (counts.contre > counts.pour) { verdict = "Résultat : Contre"; verdictClass = "contre"; }

    body.innerHTML = `
      <div class="verdict ${verdictClass}">${verdict}</div>
      <div class="turnout">${total} votant${total > 1 ? "s" : ""}</div>
      <div class="tally">
        ${tallyRow("Pour", "pour", counts.pour, total, true)}
        ${tallyRow("Contre", "contre", counts.contre, total, true)}
        ${tallyRow("Abstention", "abst", counts.abstention, total, true)}
      </div>
    `;
  } else {
    body.innerHTML = `
      <div class="eyebrow" style="margin-bottom:14px;">Participation</div>
      <div class="turnout" style="font-size:28px; margin: 24px 0 16px; font-weight:600;">
        ${total} vote${total > 1 ? "s" : ""} enregistré${total > 1 ? "s" : ""}
      </div>
    `;
  }
}

function render() {
  if (!session) {
    shellRenderedForCode = null;
    app.innerHTML = `<div class="card center hint">Chargement…</div>`;
    return;
  }
  const url = voteUrlForCode(session.code);
  ensureShell(url);

  const isVotingMode = (session.status === "voting" || session.status === "prolonged");
  const bannerClass = isVotingMode ? "voting" : session.status === "stopped" ? "stopped" : "";
  const itemNumber = history.length + 1;

  let timerHtml = "";
  if (isVotingMode) {
    if (session.status === "prolonged") {
      timerHtml = `<div class="vote-timer-extended">Temps prolongé</div>`;
    } else {
      const remainingMs = countdownDeadline ? Math.max(0, countdownDeadline - Date.now()) : 0;
      const secs = Math.ceil(remainingMs / 1000);
      const pct = countdownDuration ? (remainingMs / countdownDuration) * 100 : 0;
      const warningClass = remainingMs <= 3000 ? "warning" : "";
      const secondsHtml = SHOW_TIMER_SECONDS ? `<div id="timerSeconds" class="timer-seconds ${warningClass}">${secs}s</div>` : "";
      timerHtml = `
        ${secondsHtml}
        <div class="timer-bar-track"><div id="timerBarFill" class="timer-bar-fill ${warningClass}" style="width: ${pct}%"></div></div>
      `;
    }
  }

  let lowerContent = "";
  if (session.status === "results") {
    lowerContent = buildResultCard(counts, total, presentationMode, onlineCount);
  } else if (presentationMode) {
    lowerContent = `
    <div class="card center">
      <button type="button" class="card-icon-btn" id="openPresModalBtn" title="Agrandir en mode présentation (premier plan)" aria-label="Agrandir">
        <svg class="lucide lucide-maximize-2" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>
      </button>
      <div class="eyebrow" style="margin-bottom:8px;">Participation</div>
      <div class="turnout" style="font-size:18px; margin: 10px 0 6px;">${total} vote${total > 1 ? "s" : ""} enregistré${total > 1 ? "s" : ""}</div>
    </div>
    `;
  } else {
    const onlineHtml = `<div class="turnout" style="margin-bottom:8px;">${onlineCount} connexion${onlineCount > 1 ? "s" : ""} en ce moment</div>`;
    lowerContent = `
    <div class="card">
      <div class="eyebrow center" style="display:block; margin-bottom:6px;">Dépouillement en direct</div>
      ${onlineHtml}
      <div class="tally">
        ${tallyRow("Pour", "pour", counts.pour, total)}
        ${tallyRow("Contre", "contre", counts.contre, total)}
        ${tallyRow("Abstention", "abst", counts.abstention, total)}
      </div>
      <div class="turnout" style="margin-top:14px;">${total} vote${total > 1 ? "s" : ""} enregistré${total > 1 ? "s" : ""}</div>
    </div>
    `;
  }

  const mainContent = document.getElementById("mainContent");
  mainContent.innerHTML = `
    <div class="card center">
      <div class="eyebrow" style="margin-bottom:8px;">Vote n°${itemNumber}</div>
      <div class="status-banner ${bannerClass}">${statusLabel(session.status)}</div>
      ${timerHtml}
      <p class="hint">Cette session expirera automatiquement le ${formatExpiryDate(session)}.</p>
    </div>

    <div class="card" id="adminActionsCard">
      <div class="stack">
        ${buildActionButtons(session.status, total)}
      </div>
    </div>

    <div class="segmented-control" title="Basculer le mode d'affichage">
      <input type="radio" id="mode-org" name="display-mode" value="org" ${!presentationMode ? "checked" : ""}>
      <label for="mode-org">Organisateur</label>
      <input type="radio" id="mode-pres" name="display-mode" value="pres" ${presentationMode ? "checked" : ""}>
      <label for="mode-pres">Présentation</label>
      <div class="segment-slider"></div>
    </div>

    ${lowerContent}

    <div class="card" id="adminFooterCard">
      <div class="stack">
        <button id="downloadPdfBtn" class="secondary">Télécharger les résultats</button>
        <button id="closeBtn" class="danger">Clôture de session</button>
      </div>
      <p class="hint" style="margin-top:10px;">Ferme définitivement cette session et supprime tous ses votes de la base de données. Action irréversible.</p>
    </div>
  `;

  const bindClick = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.onclick = fn;
  };
  bindClick("startBtn", startVoting);
  bindClick("extendBtn", prolongVoting);
  bindClick("stopBtn", stopVoting);
  bindClick("resultsBtn", showResults);
  bindClick("newBtn", resetSessionForNewItem);
  bindClick("closeBtn", closeSessionPermanently);
  bindClick("openPresModalBtn", openPresModal);

  updateSidePanelLockState();

  document.getElementsByName("display-mode").forEach(radio => {
    radio.onchange = (event) => {
      presentationMode = (event.target.value === "pres");
      if (!presentationMode && isPresModalOpen) {
        closePresModal();
      }
      render();
    };
  });

  updatePresModalContent();

  const dlBtn = document.getElementById("downloadPdfBtn");
  dlBtn.onclick = downloadPdf;
  dlBtn.style.display = (total > 0 || history.length > 0) ? "block" : "none";
}

function buildResultCard(counts, total, isPresentation, onlineCount) {
  let verdict = "Égalité";
  let verdictClass = "";
  if (counts.pour > counts.contre) { verdict = "Résultat : Pour"; verdictClass = "pour"; }
  else if (counts.contre > counts.pour) { verdict = "Résultat : Contre"; verdictClass = "contre"; }

  const onlineHtml = !isPresentation ? `<div class="turnout" style="margin-bottom:8px;">${onlineCount} connexion${onlineCount > 1 ? "s" : ""} en ce moment</div>` : "";
  const expandBtn = isPresentation ? `
    <button type="button" class="card-icon-btn" id="openPresModalBtn" title="Agrandir en mode présentation (premier plan)" aria-label="Agrandir">
      <svg class="lucide lucide-maximize-2" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>
    </button>
  ` : "";

  return `
    <div class="card ${isPresentation ? "center" : ""}">
      ${expandBtn}
      <div class="verdict ${verdictClass}">${verdict}</div>
      ${onlineHtml}
      <div class="turnout">${total} votant${total > 1 ? "s" : ""}</div>
      <div class="tally">
        ${tallyRow("Pour", "pour", counts.pour, total, true)}
        ${tallyRow("Contre", "contre", counts.contre, total, true)}
        ${tallyRow("Abstention", "abst", counts.abstention, total, true)}
      </div>
    </div>
  `;
}

function tallyRow(label, cls, count, total, showPct = false) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  const countText = (showPct && total > 0) ? `${count} <span style="font-size:15px; font-weight:normal; opacity:0.75;">(${pct}%)</span>` : `${count}`;
  return `
    <div class="label ${cls}">${label}</div>
    <div class="count">${countText}</div>
    <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
  `;
}

function clearVoteTimer() {
  if (countdownInterval) clearInterval(countdownInterval);
  countdownInterval = null;
  countdownDeadline = null;
  autoStopInProgress = false;
}

function beginVoteTimer(seconds = DEFAULT_VOTE_SECONDS) {
  if (countdownInterval) clearInterval(countdownInterval);
  autoStopInProgress = false;
  countdownDuration = seconds * 1000;
  countdownDeadline = Date.now() + countdownDuration;
  countdownInterval = setInterval(() => {
    const remainingMs = Math.max(0, countdownDeadline - Date.now());
    const timerBarFill = document.getElementById("timerBarFill");
    const modalTimerBarFill = document.getElementById("modalTimerBarFill");
    const timerSeconds = document.getElementById("timerSeconds");
    if (timerBarFill || modalTimerBarFill) {
      const pct = (remainingMs / countdownDuration) * 100;
      const isWarn = remainingMs <= 3000;
      if (timerBarFill) {
        timerBarFill.style.width = pct + "%";
        timerBarFill.classList.toggle("warning", isWarn);
      }
      if (modalTimerBarFill) {
        modalTimerBarFill.style.width = pct + "%";
        modalTimerBarFill.classList.toggle("warning", isWarn);
      }
    }
    if (timerSeconds) {
      timerSeconds.textContent = Math.ceil(remainingMs / 1000) + "s";
      timerSeconds.classList.toggle("warning", remainingMs <= 3000);
    }
    if (remainingMs <= 0 && session && session.status === "voting" && !autoStopInProgress) {
      autoStopInProgress = true;
      clearInterval(countdownInterval);
      countdownInterval = null;
      stopVoting();
    }
  }, 50);
}

function startVoting() {
  closeDrawer();
  beginVoteTimer(DEFAULT_VOTE_SECONDS);
  socket.emit("start-voting", { code, hostSecret, seconds: DEFAULT_VOTE_SECONDS }, (res) => {
    if (!res.ok) { clearVoteTimer(); alert("Erreur : " + res.error); return; }
  });
}

function prolongVoting() {
  if (!session || session.status === "prolonged") return;
  closeDrawer();
  socket.emit("prolong-voting", { code, hostSecret }, (res) => {
    if (!res.ok) alert("Erreur : " + res.error);
  });
}

function stopVoting() {
  socket.emit("stop-voting", { code, hostSecret }, (res) => {
    if (!res.ok) alert("Erreur : " + res.error);
  });
}

function showResults() {
  socket.emit("show-results", { code, hostSecret }, (res) => {
    if (!res.ok) alert("Erreur : " + res.error);
  });
}

function closeSessionPermanently() {
  if (!confirm("Clôturer définitivement cette session ? Tous les votes seront supprimés et le lien ne fonctionnera plus. Cette action est irréversible.")) {
    return;
  }
  const closeBtn = document.getElementById("closeBtn");
  if (closeBtn) closeBtn.disabled = true;

  socket.emit("close-session", { code, hostSecret }, (res) => {
    if (!res.ok) {
      alert("Erreur : " + res.error);
      if (closeBtn) closeBtn.disabled = false;
      return;
    }
    clearVoteTimer();
    closePresModal();
    try {
      if (code) sessionStorage.removeItem(`host_secret_${code}`);
      sessionStorage.removeItem("host_active_code");
    } catch (_) {}
    session = null;
    app.innerHTML = `<div class="card center hint">Cette session a été clôturée et ses données ont été supprimées. <a href="index.html">Démarrer une nouvelle session</a></div>`;
  });
}

function resetSessionForNewItem() {
  const currentNum = history.length + 1;
  const nextNum = currentNum + 1;
  const msg = (session && session.status !== "results" && total > 0)
    ? `Passer au vote suivant (Vote n°${nextNum}) sans afficher les résultats ?\n\nCe vote sera clôturé et archivé pour l'export PDF. Cette action est irréversible.`
    : `Passer au vote suivant (Vote n°${nextNum}) ?\n\nLe résultat actuel sera archivé pour l'export PDF et les compteurs seront remis à zéro. Cette action est irréversible.`;

  if (!confirm(msg)) {
    return;
  }
  const newBtn = document.getElementById("newBtn");
  if (newBtn) newBtn.disabled = true;

  socket.emit("new-item", { code, hostSecret }, (res) => {
    if (newBtn) newBtn.disabled = false;
    if (!res.ok) {
      alert("Erreur : " + res.error);
      return;
    }
  });
}

// --- Écoute des événements serveur (diffusion + resynchronisation) ---

let listenersAttached = false;
function attachSocketListeners() {
  if (listenersAttached) return;
  listenersAttached = true;

  socket.on("session-updated", (payload) => {
    if (!session) return;
    session.status = payload.status;

    if (payload.status === "voting") {
      beginVoteTimer(payload.seconds || DEFAULT_VOTE_SECONDS);
    } else {
      clearVoteTimer();
    }
    if (payload.status === "results" && payload.counts) {
      counts = payload.counts;
      total = payload.total;
    }
    if (payload.reset) {
      counts = { pour: 0, contre: 0, abstention: 0 };
      total = 0;
      if (payload.history) {
        history = payload.history;
      }
    }
    render();
  });

  socket.on("results:update", (payload) => {
    counts = payload.counts;
    total = payload.total;
    render();
  });

  socket.on("presence-updated", (payload) => {
    onlineCount = payload.onlineCount;
    render();
  });

  socket.on("session-lock-updated", (payload) => {
    if (!session) return;
    session.is_locked = Boolean(payload.is_locked);
    updateSidePanelLockState();
    render();
  });

  socket.on("session-closed", () => {
    clearVoteTimer();
    closePresModal();
    try {
      if (code) sessionStorage.removeItem(`host_secret_${code}`);
      sessionStorage.removeItem("host_active_code");
    } catch (_) {}
    session = null;
    app.innerHTML = `<div class="card center hint">Cette session a été clôturée et ses données ont été supprimées. <a href="index.html">Démarrer une nouvelle session</a></div>`;
  });
}

// Rejoint le dashboard : appelé à la connexion initiale ET à chaque
// reconnexion socket (coupure Wi-Fi/4G), pour ne jamais rester bloqué
// sur un état obsolète après une coupure.
function renderInvalidLinkCard(message) {
  const card = document.createElement("div");
  card.className = "card center hint";
  card.append(message + " ");
  const link = document.createElement("a");
  link.href = "index.html";
  link.textContent = "Démarrer une nouvelle session";
  card.appendChild(link);
  app.replaceChildren(card);
}

function joinSession() {
  if (!code || !hostSecret || !socket) {
    renderInvalidLinkCard("Lien invalide.");
    return;
  }
  socket.emit("join-as-host", { code, hostSecret }, (res) => {
    if (!res.ok) {
      if (!session) {
        renderInvalidLinkCard("Lien invalide ou expiré.");
      }
      return;
    }
    const isFirstLoad = !session;
    const wasVoting = session && (session.status === "voting" || session.status === "prolonged");
    session = res.session;
    counts = res.counts;
    total = res.total;
    onlineCount = res.onlineCount || 0;
    if (res.history) {
      history = res.history;
    }
    const isMobile = window.matchMedia("(max-width: 768px)").matches;
    if (isFirstLoad && session.status === "idle" && total === 0 && history.length === 0 && !isMobile) {
      isDrawerOpen = true;
    }

    // Si le vote était en cours et qu'aucun minuteur local ne tourne
    // (ex : reprise après coupure réseau), on relance le minuteur sur le
    // temps réellement restant (calculé côté serveur depuis voting_ends_at),
    // pas sur une durée fixe.
    if (session.status === "voting" && !countdownInterval) {
      if (res.remainingSeconds > 0) {
        beginVoteTimer(res.remainingSeconds);
      } else {
        // Le délai était déjà écoulé pendant la coupure : on clôt tout
        // de suite plutôt que d'afficher un minuteur qui n'existe plus.
        render();
        stopVoting();
        return;
      }
    } else if (session.status !== "voting" && !wasVoting) {
      clearVoteTimer();
    }

    render();
  });
}

if (socket) {
  attachSocketListeners();
  socket.on("connect", joinSession);
} else {
  joinSession();
}

let isTypstInitialized = false;

async function downloadPdf() {
  const btn = document.getElementById("downloadPdfBtn");
  const originalText = btn.innerHTML;
  btn.innerHTML = "Génération...";
  btn.disabled = true;

  try {
    const { $typst } = await import('https://cdn.jsdelivr.net/npm/@myriaddreamin/typst.ts@0.7.0/dist/esm/contrib/all-in-one-lite.bundle.js');
    if (!isTypstInitialized) {
      await $typst.setCompilerInitOptions({
        getModule: () => 'https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-web-compiler@0.7.0/pkg/typst_ts_web_compiler_bg.wasm'
      });
      
      const fontUrls = [
        'fonts/Arial.ttf',
        'fonts/Arial Bold.ttf',
        'fonts/Courier New.ttf',
        'fonts/FiraCode-Regular.ttf',
        'fonts/Helvetica.ttc',
        'fonts/Menlo.ttc'
      ];
      const fontBuffers = (await Promise.all(
        fontUrls.map(path => fetch(path).then(r => r.arrayBuffer()).catch(() => null))
      )).filter(Boolean).map(buf => new Uint8Array(buf));

      if (fontBuffers.length) {
        const { TypstSnippet } = await import('https://cdn.jsdelivr.net/npm/@myriaddreamin/typst.ts@0.7.0/dist/esm/contrib/all-in-one-lite.bundle.js');
        $typst.use(TypstSnippet.preloadFonts(fontBuffers));
      }
      isTypstInitialized = true;
    }

    const fetchTypstFile = async (path) => {
      const res = await fetch(path);
      if (!res.ok) throw new Error(`Impossible de charger ${path}`);
      return res.text();
    };

    const [libTyp, translationsTyp, showy, func, id, pre, sections, shadows] = await Promise.all([
      fetchTypstFile('/typ/vote-card/lib.typ'),
      fetchTypstFile('/typ/vote-card/translations.typ'),
      fetchTypstFile('/typ/showybox/showy.typ'),
      fetchTypstFile('/typ/showybox/lib/func.typ'),
      fetchTypstFile('/typ/showybox/lib/id.typ'),
      fetchTypstFile('/typ/showybox/lib/pre-rendering.typ'),
      fetchTypstFile('/typ/showybox/lib/sections.typ'),
      fetchTypstFile('/typ/showybox/lib/shadows.typ')
    ]);

    $typst.addSource('/typ/vote-card/lib.typ', libTyp);
    // lib.typ importe "translations.typ", résolu dans le même dossier
    $typst.addSource('/typ/vote-card/translations.typ', translationsTyp);
    
    // Ajout de showybox au système de fichiers virtuel
    $typst.addSource('/typ/showybox/showy.typ', showy);
    $typst.addSource('/typ/showybox/lib/func.typ', func);
    $typst.addSource('/typ/showybox/lib/id.typ', id);
    $typst.addSource('/typ/showybox/lib/pre-rendering.typ', pre);
    $typst.addSource('/typ/showybox/lib/sections.typ', sections);
    $typst.addSource('/typ/showybox/lib/shadows.typ', shadows);

    const dateStr = new Date().toLocaleString('fr-FR', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });

    const allResults = history.map(h => ({ ...h }));
    if (total > 0 || (session && session.status === "results")) {
      allResults.push({ numero: allResults.length + 1, pour: counts.pour, contre: counts.contre, abstention: counts.abstention, total: total });
    }

    const cardsTypst = allResults.map(r => `  [#vote-card(numero: ${r.numero}, pour: ${r.pour}, contre: ${r.contre}, abstention: ${r.abstention}, connexions: ${r.total})]`).join(',\n');

    const typstCode = `
#import "/typ/vote-card/lib.typ": vote-card
#import "/typ/showybox/showy.typ": *

#set page(margin: 1.5cm, fill: rgb("#ffffff"), footer: align(center)[Page #context here().page() sur #context counter(page).final().at(0) ])
#set text(font: ("Helvetica", "Arial", "sans-serif"))

#showybox(
  frame: (
    radius: 0pt,
    thickness: 0.5pt,
  ),
  shadow: (
    offset: 3pt,
  ),
  align: center,
  align(center)[#text(size: 15pt)[Résultats des votes de la session ${session ? session.code : ''}]],
)

#v(2em)
Document généré le ${dateStr}

#v(2em)
#grid(
  columns: 3,
  stroke: .0pt,
  column-gutter: 1em,
  row-gutter: 1em,
  inset: 5pt,
  align: center + horizon,
${cardsTypst}
)
`;

    $typst.addSource('/main.typ', typstCode);
    const pdfBytes = await $typst.pdf({ mainFilePath: '/main.typ' });

    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
    // On libérera l'URL au bout de quelques secondes pour être sûr que l'onglet l'a bien chargée
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    alert("Erreur lors de la génération du PDF : " + err.message);
    console.error(err);
  } finally {
    btn.innerHTML = originalText;
    btn.disabled = false;
  }
}
