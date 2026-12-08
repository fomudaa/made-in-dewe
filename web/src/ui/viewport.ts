/**
 * Touch device detection, mobile keyboard viewport lock, fullscreen helper,
 * and hidden-tab timer keepalive (clean TS port of gt-localhost ViewportLock + GameInterstitial).
 */

export function isTouchDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ||
    (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches)
  );
}

export function isPortraitPhone(): boolean {
  if (!isTouchDevice() || typeof window === "undefined") return false;
  const minDim = Math.min(window.innerWidth, window.innerHeight);
  return minDim < 620 && window.innerHeight > window.innerWidth;
}

export function tryEnterFullscreen(): void {
  try {
    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    const isFs =
      Boolean(document.fullscreenElement) ||
      Boolean((document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement);
    if (isFs) return;
    const req = el.requestFullscreen ?? el.webkitRequestFullscreen;
    if (req) {
      const res = req.call(el);
      if (res && typeof res.catch === "function") void res.catch(() => {});
    }
    const orient = screen.orientation as (ScreenOrientation & { lock?: (m: string) => Promise<void> }) | undefined;
    if (orient?.lock) {
      void orient.lock("landscape").catch(() => {});
    }
  } catch {
    // fullscreen/orientation lock may be blocked on iOS Safari
  }
}

export function toggleFullscreen(): void {
  const doc = document as Document & {
    webkitFullscreenElement?: Element;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  if (doc.fullscreenElement || doc.webkitFullscreenElement) {
    const exit = doc.exitFullscreen ?? doc.webkitExitFullscreen;
    if (exit) void Promise.resolve(exit.call(doc)).catch(() => {});
  } else {
    tryEnterFullscreen();
  }
}

/**
 * Installs background-tab `requestAnimationFrame` fallback so Chrome throttling
 * does not freeze connection ticks, plus mobile virtual-keyboard scroll locking.
 */
export function installViewportAndKeepaliveGuards(): void {
  // Keep rAF ticking gently when the browser tab is hidden.
  const origRaf = window.requestAnimationFrame?.bind(window);
  const origCaf = window.cancelAnimationFrame?.bind(window);
  if (origRaf) {
    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      if (!document.hidden) return origRaf(cb);
      return window.setTimeout(() => cb(performance.now()), 64);
    };
    window.cancelAnimationFrame = (id: number): void => {
      window.clearTimeout(id);
      if (origCaf) origCaf(id);
    };
  }

  // Prevent iOS/Android virtual keyboard from scrolling body off-origin.
  if (isTouchDevice()) {
    const resetScroll = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    };
    window.addEventListener("scroll", resetScroll, { passive: true });
    window.visualViewport?.addEventListener("scroll", resetScroll, { passive: true });
  }
}
