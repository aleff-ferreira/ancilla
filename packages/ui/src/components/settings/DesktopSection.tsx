import { useState } from "react";
import { DesktopSwitches } from "../assistant/DesktopPanel.js";

/**
 * Desktop mode in Settings: Watch, Act, and keeping the Sentinel running when the window is closed. All three start off. The order
 * itself (what it keeps connected, what it will run, its fingerprint) is approved on its card in the Assistant's Desktop tab.
 */
export function DesktopSection() {
  const [bump, setBump] = useState(0);
  // Only the saved settings are read here: a look at Settings must not start the Sentinel on a machine that never switched it on.
  return <DesktopSwitches light bump={bump} changed={() => setBump((n) => n + 1)} />;
}
