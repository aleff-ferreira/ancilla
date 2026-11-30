import type { WebAncillaClient } from "./webClient.js";

/** Reopening a tray window can reuse the same webview. */
export function bindDesktopHotspot(client: Pick<WebAncillaClient, "companion">): () => void {
  if (!("__TAURI_INTERNALS__" in window) || !/^Win/i.test(navigator.platform)) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let stopped = false;
  let pending = false;
  let lastActivation = -Infinity;
  const delays = [1000, 4000, 12000, 30000];

  function cancel() {
    generation++;
    clearTimeout(timer);
    pending = false;
  }
  function opening() {
    if (stopped || document.hidden || pending || performance.now() - lastActivation < 1000) return;
    const current = ++generation;
    pending = true;
    async function activate(attempt: number) {
      try {
        const result = await client.companion<{ state?: string }>("POST", "/private-wifi", { action: "open" });
        if (generation === current) {
          lastActivation = performance.now();
          if (result?.state) window.dispatchEvent(new CustomEvent("ancilla-hotspot-status", { detail: result }));
        }
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (generation === current && attempt < delays.length && (status === 0 || status === 401 || status === 503)) {
          timer = setTimeout(() => void activate(attempt + 1), delays[attempt]);
          return;
        }
      }
      if (generation === current) pending = false;
    }
    timer = setTimeout(() => void activate(0), 0);
  }
  function visibility() {
    if (document.hidden) {
      cancel();
      stopped = false;
      lastActivation = -Infinity;
    } else opening();
  }
  function manualStop() { stopped = true; cancel(); }
  opening();
  window.addEventListener("focus", opening);
  window.addEventListener("ancilla-hotspot-stop", manualStop);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    cancel();
    window.removeEventListener("focus", opening);
    window.removeEventListener("ancilla-hotspot-stop", manualStop);
    document.removeEventListener("visibilitychange", visibility);
  };
}
