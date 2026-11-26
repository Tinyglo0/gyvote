function createTimeoutSignal(ms) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return { signal: AbortSignal.timeout(ms), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
}

document.getElementById("createBtn").addEventListener("click", async () => {
  const btn = document.getElementById("createBtn");
  const err = document.getElementById("err");
  btn.disabled = true;
  err.style.display = "none";

  const { signal, cleanup } = createTimeoutSignal(10000);
  try {
    const response = await fetch("/api/sessions", {
      method: "POST",
      signal,
    });
    const res = await response.json();
    if (!response.ok || !res.ok) {
      err.textContent = "Erreur : " + (res?.error || "Erreur lors de la création de la session");
      err.style.display = "block";
      btn.disabled = false;
      return;
    }
    try {
      sessionStorage.setItem("host_active_code", res.code);
      sessionStorage.setItem(`host_secret_${res.code}`, res.hostSecret);
    } catch (_) {}
    window.location.href = "host.html";
  } catch (e) {
    err.textContent =
      e?.name === "TimeoutError" || e?.name === "AbortError"
        ? "Erreur : Le serveur met trop de temps à répondre."
        : "Erreur réseau lors de la création de la session.";
    err.style.display = "block";
    btn.disabled = false;
  } finally {
    cleanup();
  }
});

document.getElementById("joinBtn").addEventListener("click", async () => {
  const joinBtn = document.getElementById("joinBtn");
  const joinErr = document.getElementById("joinErr");
  const code = document.getElementById("joinCode").value.trim().toUpperCase();
  joinErr.style.display = "none";
  if (!code) {
    joinErr.textContent = "Saisissez d'abord un code de session";
    joinErr.style.display = "block";
    return;
  }
  joinBtn.disabled = true;

  const { signal, cleanup } = createTimeoutSignal(3000);
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(code)}/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voterId: getVoterId() }),
      signal,
    });
    const res = await response.json();
    joinBtn.disabled = false;
    if (res && !res.ok) {
      joinErr.textContent = res.error || "Session introuvable";
      joinErr.style.display = "block";
      return;
    }
    window.location.href = voteUrlForCode(code);
  } catch (e) {
    joinBtn.disabled = false;
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      window.location.href = voteUrlForCode(code);
      return;
    }
    joinErr.textContent = "Impossible de vérifier la session";
    joinErr.style.display = "block";
  } finally {
    cleanup();
  }
});

document.getElementById("joinCode").addEventListener("keydown", (e) => {
  if (e.key === "Enter") document.getElementById("joinBtn").click();
});

document.getElementById("joinCode")?.focus();
