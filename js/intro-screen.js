/**
 * ============================================================================
 * 21. ANIMATED INTRODUCTION SCREEN (presentation only)
 * Guided slide tour of the app. Shown on load until the user ticks
 * "Do not show again" (remembered in localStorage; unticked closes show it
 * again next visit). Replayable any time from the i button before the
 * BRIR & Calibration tab (or forced with ?intro / #intro). Auto-advances
 * unless the user prefers reduced motion or is interacting with the card.
 * ============================================================================
 */
(function initIntroScreen() {
  const overlay = document.getElementById("introOverlay");
  const slides = Array.from(document.querySelectorAll("[data-intro-slide]"));
  if (!overlay || !slides.length) return;
  const backdrop = document.getElementById("introBackdrop");
  const card = overlay.querySelector(".intro-card");
  const btnPrev = document.getElementById("introPrevBtn");
  const btnNext = document.getElementById("introNextBtn");
  const btnSkip = document.getElementById("introSkipBtn");
  const btnClose = document.getElementById("introCloseBtn");
  const counter = document.getElementById("introCounter");
  const autoFill = document.getElementById("introAutoFill");
  const infoBtn = document.getElementById("introInfoBtn");
  const suppressChk = document.getElementById("introSuppressChk");
  const dots = Array.from(document.querySelectorAll("[data-intro-dot]"));
  if (!btnPrev || !btnNext || !btnSkip || !btnClose) return;

  const LS_KEY = "mybrirIntroDoNotShow";
  const AUTO_MS = 5200; // keep in sync with .intro-auto-fill.run duration in index.html
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let idx = 0;
  let timer = null;
  let scrollLocked = false;
  let prevOverflow = "";
  let prevPaddingRight = "";
  let opener = null;

  const isSuppressed = () => {
    try { return localStorage.getItem(LS_KEY) === "1"; } catch (_) { return false; }
  };
  const setSuppressed = (on) => {
    try {
      if (on) localStorage.setItem(LS_KEY, "1");
      else localStorage.removeItem(LS_KEY);
    } catch (_) {}
  };
  const isOpen = () => !overlay.classList.contains("hidden");

  // Same scroll-lock compensation as the popovers (js/ui-tabs.js): pad <html> by the
  // measured layout shift so the page behind does not jump when the
  // scrollbar gutter collapses under overflow:hidden. Forced reflows guard
  // against stale root clientWidth reads right after an overflow change.
  function lockScroll() {
    if (scrollLocked) return;
    const root = document.documentElement;
    void root.offsetWidth;
    const widthBefore = root.clientWidth;
    prevOverflow = root.style.overflow;
    prevPaddingRight = root.style.paddingRight;
    root.style.overflow = "hidden";
    void root.offsetWidth;
    const shift = root.clientWidth - widthBefore;
    if (shift > 0) root.style.paddingRight = shift + "px";
    scrollLocked = true;
  }
  function unlockScroll() {
    if (!scrollLocked) return;
    const root = document.documentElement;
    root.style.overflow = prevOverflow;
    root.style.paddingRight = prevPaddingRight;
    scrollLocked = false;
  }

  function restartAutoFill(run) {
    if (!autoFill) return;
    autoFill.classList.remove("run");
    autoFill.style.animationPlayState = "";
    if (run) {
      void autoFill.offsetWidth;
      autoFill.classList.add("run");
    }
  }
  function clearTimer() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  }
  function scheduleAuto() {
    clearTimer();
    restartAutoFill(false);
    if (reducedMotion || idx >= slides.length - 1) return;
    restartAutoFill(true);
    timer = setTimeout(() => goTo(idx + 1), AUTO_MS);
  }
  function pauseAuto() {
    clearTimer();
    if (autoFill) autoFill.style.animationPlayState = "paused";
  }
  function resumeAuto() {
    if (!isOpen()) return;
    scheduleAuto();
  }

  function goTo(i) {
    idx = Math.max(0, Math.min(slides.length - 1, i));
    slides.forEach((slide, j) => {
      slide.classList.toggle("active", j === idx);
      slide.setAttribute("aria-hidden", String(j !== idx));
    });
    dots.forEach((dot, j) => {
      const on = j === idx;
      dot.classList.toggle("active", on);
      if (on) dot.setAttribute("aria-current", "true"); else dot.removeAttribute("aria-current");
    });
    if (counter) counter.textContent = `${idx + 1} / ${slides.length}`;
    btnPrev.disabled = idx === 0;
    btnPrev.style.opacity = idx === 0 ? "0.45" : "";
    btnSkip.style.visibility = idx === slides.length - 1 ? "hidden" : "visible";
    btnNext.textContent = idx === slides.length - 1 ? "Get started" : "Next";
    scheduleAuto();
  }

  function show() {
    if (isOpen()) return;
    opener = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    if (suppressChk) suppressChk.checked = isSuppressed();
    overlay.classList.remove("hidden");
    lockScroll();
    // Focus before goTo(): the resulting focusin would otherwise pause the
    // auto-advance timer that goTo() just started.
    btnNext.focus();
    goTo(0);
  }

  function hide() {
    if (!isOpen()) return;
    clearTimer();
    restartAutoFill(false);
    overlay.classList.add("hidden");
    unlockScroll();
    // Only an explicit "Do not show again" tick suppresses future auto-shows;
    // closing unticked keeps the intro coming back on the next load.
    setSuppressed(Boolean(suppressChk && suppressChk.checked));
    if (opener && document.contains(opener) && typeof opener.focus === "function") {
      try { opener.focus(); } catch (_) {}
    }
    opener = null;
  }

  btnNext.addEventListener("click", () => {
    if (idx >= slides.length - 1) hide();
    else goTo(idx + 1);
  });
  btnPrev.addEventListener("click", () => goTo(idx - 1));
  btnSkip.addEventListener("click", hide);
  btnClose.addEventListener("click", hide);
  if (backdrop) backdrop.addEventListener("click", hide);
  dots.forEach((dot) => dot.addEventListener("click", () => goTo(Number(dot.getAttribute("data-intro-dot") || 0))));
  if (infoBtn) infoBtn.addEventListener("click", show);
  if (suppressChk) {
    // Apply immediately, so ticking the box sticks even if the tab is
    // closed without dismissing the card.
    suppressChk.addEventListener("change", () => setSuppressed(suppressChk.checked));
  }

  // Pause auto-advance while the pointer is over the card or focus is inside it.
  if (card) {
    card.addEventListener("pointerenter", pauseAuto);
    card.addEventListener("pointerleave", resumeAuto);
    card.addEventListener("focusin", pauseAuto);
    card.addEventListener("focusout", (e) => {
      if (!e.relatedTarget || !card.contains(e.relatedTarget)) resumeAuto();
    });
  }

  document.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    if (e.key === "Escape") { hide(); return; }
    if (e.target && e.target.closest && e.target.closest("input, select, textarea, [contenteditable]")) return;
    if (e.key === "ArrowRight" && idx < slides.length - 1) goTo(idx + 1);
    else if (e.key === "ArrowLeft" && idx > 0) goTo(idx - 1);
  });

  // Show on load until suppressed via the checkbox, unless forced via ?intro or #intro.
  const forced = new URLSearchParams(window.location.search).has("intro") || window.location.hash === "#intro";
  if (forced || !isSuppressed()) {
    setTimeout(show, 700);
  }
})();
