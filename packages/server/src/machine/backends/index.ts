import type { MachineBackend, MachineBackendCapabilities } from "../types.js";
import {
  EMBEDDED_LINUX_WORKER_PY,
  LinuxMachineBackend,
  type LinuxBackendOptions,
  resolveLinuxWorkerPath,
} from "./linux.js";
import {
  MACOS_CGEVENT_TAG,
  MacosMachineBackend,
  type MacosBackendOptions,
  chunkUtf16Safe,
  resolveMacosKeyCode,
} from "./macos.js";
import { MockMachineBackend, type MockMachineBackendOptions } from "./mock.js";
import {
  WINDOWS_SENDINPUT_TAG,
  WindowsMachineBackend,
  type WindowsBackendOptions,
  buildWindowsWorkerScript,
  resolveWindowsVirtualKey,
} from "./windows.js";

export {
  EMBEDDED_LINUX_WORKER_PY,
  LinuxMachineBackend,
  MACOS_CGEVENT_TAG,
  MacosMachineBackend,
  MockMachineBackend,
  WINDOWS_SENDINPUT_TAG,
  WindowsMachineBackend,
  buildWindowsWorkerScript,
  chunkUtf16Safe,
  resolveLinuxWorkerPath,
  resolveMacosKeyCode,
  resolveWindowsVirtualKey,
};

export type {
  LinuxBackendOptions,
  MacosBackendOptions,
  MockMachineBackendOptions,
  WindowsBackendOptions,
};

export type MachineBackendKind = "auto" | "linux" | "macos" | "windows" | "mock";

export interface CreateMachineBackendOptions {
  kind?: MachineBackendKind;
  platform?: NodeJS.Platform;
  linux?: LinuxBackendOptions;
  macos?: MacosBackendOptions;
  windows?: WindowsBackendOptions;
  mock?: MockMachineBackendOptions;
}

export function resolveBackendKind(
  kind: MachineBackendKind = "auto",
  platform: NodeJS.Platform = process.platform,
): Exclude<MachineBackendKind, "auto"> {
  if (kind !== "auto") return kind;
  if (platform === "linux") return "linux";
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  throw new Error(`Unsupported platform for automatic machine backend selection: ${platform}`);
}

export function createMachineBackend(opts: CreateMachineBackendOptions = {}): MachineBackend {
  const resolved = resolveBackendKind(opts.kind ?? "auto", opts.platform ?? process.platform);
  if (resolved === "mock") {
    return new MockMachineBackend(opts.mock);
  }
  if (resolved === "linux") {
    return new LinuxMachineBackend(opts.linux);
  }
  if (resolved === "macos") {
    return new MacosMachineBackend(opts.macos);
  }
  if (resolved === "windows") {
    return new WindowsMachineBackend(opts.windows);
  }
  throw new Error(`Unsupported machine backend kind: ${String(resolved)}`);
}

export async function detectBackendCapabilities(
  opts: CreateMachineBackendOptions = {},
): Promise<MachineBackendCapabilities> {
  let backend: MachineBackend;
  try {
    backend = createMachineBackend(opts);
  } catch (err) {
    return {
      ax: false,
      hid: false,
      screenCapture: false,
      clipboard: false,
      windowManage: false,
      multiDisplay: false,
      degradedReasons: [err instanceof Error ? err.message : "unsupported_platform"],
    };
  }
  try {
    if (typeof backend.getCapabilities === "function") {
      return await backend.getCapabilities();
    }
    return {
      ax: true,
      hid: true,
      screenCapture: true,
      clipboard: true,
      windowManage: true,
      multiDisplay: false,
    };
  } finally {
    if (typeof backend.dispose === "function") {
      await backend.dispose().catch(() => undefined);
    }
  }
}
