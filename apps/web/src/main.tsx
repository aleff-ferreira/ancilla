// Ancilla Web Application - Production Bootstrap & Root Router

import { StrictMode, useEffect, useMemo, useSyncExternalStore } from "react";
import { createRoot as createDomRoot } from "react-dom/client";
import { AncillaApp as AncillaMainApp } from "@ancilla/ui";
import { Connect as ConnectModal } from "./Connect.js";
import {
  desktopFrame as getDesktopFrame,
  titlebarOverlay as getTitlebarOverlay,
  bindDesktopZoom as initDesktopZoom,
} from "./frame.js";
import { bindDesktopLinks as initDesktopLinks } from "./links.js";
import { appNotifier as getAppNotifier } from "./notifier.js";
import { desktopUpdater as getDesktopUpdater } from "./updater.js";
import { WebAncillaClient } from "./webClient.js";
import { bindDesktopHotspot } from "./desktopHotspot.js";
import { appPlatform as getAppPlatform } from "./platform.js";
import "./theme.css";

// Bind desktop-specific zoom controls and system link navigation handlers
initDesktopZoom();
initDesktopLinks();

const rootMountPoint = document.getElementById("root");
if (!rootMountPoint) {
  throw new Error("Ancilla web mount failure: DOM container '#root' was not found.");
}
function listenHashRoute(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
function checkIsConnectRoute(): boolean {
  return window.location.hash === "#/connect";
}
function checkIsHudRoute(): boolean {
  return window.location.hash === "#/hud";
}

// Root Application Router Component
// Swaps between daemon connection setup modal and main Ancilla workspace.
function AncillaRoot(): JSX.Element {
  const isConnectActive = useSyncExternalStore(listenHashRoute, checkIsConnectRoute, () => false);
  const isHudActive = useSyncExternalStore(listenHashRoute, checkIsHudRoute, () => false);
  const clientInstance = useMemo(() => new WebAncillaClient(), []);
  const platformConfig = useMemo(() => getAppPlatform(), []);
  const frameLayout = useMemo(() => getDesktopFrame(), []);
  const titleOverlay = useMemo(() => getTitlebarOverlay(), []);
  // Only the main window looks after updates: the companion HUD, a second page, would download and install them too.
  const updaterService = useMemo(() => (checkIsHudRoute() ? undefined : getDesktopUpdater()), []);
  const notifierService = useMemo(() => getAppNotifier(), []);
  useEffect(() => {
    if (!isConnectActive && !isHudActive) return bindDesktopHotspot(clientInstance);
  }, [clientInstance, isConnectActive, isHudActive]);

  if (isConnectActive) {
    return (
      <ConnectModal
        onDone={() => {
          const targetUrl = window.location.pathname || "/";
          window.location.replace(targetUrl);
        }}
      />
    );
  }

  return (
    <AncillaMainApp
      client={clientInstance}
      platform={platformConfig}
      frame={frameLayout}
      titlebarOverlay={titleOverlay}
      updater={updaterService}
      notifier={notifierService}
      hudMode={isHudActive}
    />
  );
}

// Mount root component inside React strict mode
createDomRoot(rootMountPoint).render(
  <StrictMode key="ancilla-web-strict">
    <AncillaRoot />
  </StrictMode>
);
