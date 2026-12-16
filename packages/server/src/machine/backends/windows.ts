import { execFile as nodeExecFile, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../../assistant/secrets.js";
import {
  PerceptionError,
  buildAxSnapshot,
  decodePng,
  encodePng,
  filterSecureAxTree,
  formatAxTable,
  frameToGlobal,
  isAxElementActionable,
  isPasswordOrSecureElement,
  norm1000RectToFrame,
  norm1000ToAxis,
  norm1000ToFrame,
  normalizeAxRole,
  scaleRgba,
} from "../perception.js";
import type {
  AxElement,
  AxElementSummary,
  AxQueryOptions,
  AxSnapshot,
  BackendActionResult,
  ClipboardContent,
  ClipboardWriteInput,
  CoordSpace,
  DisplayInfo,
  EnvInfo,
  GpuInfo,
  GuiAction,
  MachineBackend,
  MachineBackendCapabilities,
  MouseButton,
  ObserveScreenOptions,
  Point,
  ProcessBind,
  ProcessFilter,
  ProcessInfo,
  Rect,
  ScreenObservation,
  SystemInfo,
  WindowCommand,
  WindowInfo,
  WindowSummary,
} from "../types.js";
import type { ExecCommandFn, SpawnWorkerFn, WorkerChildLike } from "./linux.js";

const execFileAsync = promisify(nodeExecFile);

export const WINDOWS_SENDINPUT_TAG = 0x414e434c; // 'ANCL'

const SENSITIVE_ENV_RE =
  /^ANCILLA_|_(?:API_KEY|API_TOKEN|SECRET|SECRET_ACCESS_KEY|SESSION_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BOT_TOKEN|PERSONAL_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|AUTHKEY|SERVICE_ROLE_KEY)$|^(?:AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GH_TOKEN|GITHUB_TOKEN|COPILOT_GITHUB_TOKEN|HF_TOKEN|NPM_TOKEN|FIREBASE_TOKEN|VERCEL_TOKEN|SLACK_TOKEN|DISCORD_TOKEN|MUSE_TOKEN|CLOUDSDK_AUTH_ACCESS_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL|PGPASSWORD|MYSQL_PWD|REDIS_PASSWORD|TAILSCALE_AUTHKEY|TS_AUTHKEY)$/i;

function buildScrubbedEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v !== "string") continue;
      if (SENSITIVE_ENV_RE.test(k)) continue;
      clean[k] = v;
    }
  }
  return clean;
}

export function buildWindowsWorkerScript(): string {
  return `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes

$asmName = New-Object System.Reflection.AssemblyName("AncillaNativeAsm")
$asmBuilder = if ([System.Reflection.Emit.AssemblyBuilder].GetMethod("DefineDynamicAssembly", [type[]]@([System.Reflection.AssemblyName], [System.Reflection.Emit.AssemblyBuilderAccess]))) {
  [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
} else {
  [AppDomain]::CurrentDomain.DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
}
$modBuilder = $asmBuilder.DefineDynamicModule("AncillaNativeMod")
$typeBuilder = $modBuilder.DefineType("AncillaNative", [System.Reflection.TypeAttributes]::Public -bor [System.Reflection.TypeAttributes]::Abstract -bor [System.Reflection.TypeAttributes]::Sealed)

function Add-NativeMethod([string]$dll, [string]$name, [type]$ret, [type[]]$params) {
  $attrs = [System.Reflection.MethodAttributes]::Public -bor [System.Reflection.MethodAttributes]::Static -bor [System.Reflection.MethodAttributes]::PinvokeImpl
  $mb = $typeBuilder.DefinePInvokeMethod($name, $dll, $attrs, [System.Reflection.CallingConventions]::Standard, $ret, $params, [System.Runtime.InteropServices.CallingConvention]::Winapi, [System.Runtime.InteropServices.CharSet]::Unicode)
  $mb.SetImplementationFlags($mb.GetMethodImplementationFlags() -bor [System.Reflection.MethodImplAttributes]::PreserveSig)
}

$refUint = [uint32].MakeByRefType()
Add-NativeMethod "user32.dll" "SetProcessDpiAwarenessContext" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "SetProcessDPIAware" ([bool]) @()
Add-NativeMethod "user32.dll" "MonitorFromRect" ([IntPtr]) @([int[]], [uint32])
Add-NativeMethod "shcore.dll" "GetDpiForMonitor" ([int]) @([IntPtr], [int], $refUint, $refUint)
Add-NativeMethod "user32.dll" "GetTopWindow" ([IntPtr]) @([IntPtr])
Add-NativeMethod "user32.dll" "GetWindow" ([IntPtr]) @([IntPtr], [uint32])
Add-NativeMethod "user32.dll" "IsWindowVisible" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "IsIconic" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "IsZoomed" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "GetWindowText" ([int]) @([IntPtr], [System.Text.StringBuilder], [int])
Add-NativeMethod "user32.dll" "GetWindowTextLength" ([int]) @([IntPtr])
Add-NativeMethod "user32.dll" "GetWindowThreadProcessId" ([uint32]) @([IntPtr], $refUint)
Add-NativeMethod "user32.dll" "GetForegroundWindow" ([IntPtr]) @()
Add-NativeMethod "user32.dll" "SetForegroundWindow" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "BringWindowToTop" ([bool]) @([IntPtr])
Add-NativeMethod "user32.dll" "AttachThreadInput" ([bool]) @([uint32], [uint32], [bool])
Add-NativeMethod "kernel32.dll" "GetCurrentThreadId" ([uint32]) @()
Add-NativeMethod "user32.dll" "ShowWindow" ([bool]) @([IntPtr], [int])
Add-NativeMethod "user32.dll" "SetWindowPos" ([bool]) @([IntPtr], [IntPtr], [int], [int], [int], [int], [uint32])
Add-NativeMethod "user32.dll" "PostMessage" ([bool]) @([IntPtr], [uint32], [IntPtr], [IntPtr])
Add-NativeMethod "user32.dll" "GetWindowRect" ([bool]) @([IntPtr], [int[]])
Add-NativeMethod "dwmapi.dll" "DwmGetWindowAttribute" ([int]) @([IntPtr], [int], [int[]], [int])
Add-NativeMethod "user32.dll" "SendInput" ([uint32]) @([uint32], [byte[]], [int])

$null = $typeBuilder.CreateType()
$script:InputTag = [uint64]0x414E434C
$script:PtrSize = [IntPtr]::Size
$script:InputCbSize = if ($script:PtrSize -eq 8) { 40 } else { 28 }

try {
  if (-not [AncillaNative]::SetProcessDpiAwarenessContext([IntPtr](-4))) {
    [void][AncillaNative]::SetProcessDPIAware()
  }
} catch {
  try { [void][AncillaNative]::SetProcessDPIAware() } catch {}
}

function Get-ProcessStartTimeMs([uint32]$pidNum) {
  if ($pidNum -le 0) { return 0 }
  try {
    $proc = [System.Diagnostics.Process]::GetProcessById([int]$pidNum)
    try {
      return [DateTimeOffset]::new($proc.StartTime).ToUnixTimeMilliseconds()
    } finally {
      $proc.Dispose()
    }
  } catch {
    return 0
  }
}

function Write-Ndjson($obj) {
  $line = ($obj | ConvertTo-Json -Depth 12 -Compress)
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

function Invoke-Sta([scriptblock]$fn, $arg = $null) {
  if ([System.Threading.Thread]::CurrentThread.GetApartmentState() -eq [System.Threading.ApartmentState]::STA) {
    return (& $fn $arg)
  }
  $rs = [runspacefactory]::CreateRunspace()
  $rs.ApartmentState = [System.Threading.ApartmentState]::STA
  $rs.ThreadOptions = [System.Management.Automation.Runspaces.PSThreadOptions]::ReuseThread
  $rs.Open()
  $ps = [powershell]::Create()
  try {
    $ps.Runspace = $rs
    [void]$ps.AddScript($fn.ToString()).AddArgument($arg)
    $res = $ps.Invoke()
    if ($ps.HadErrors -and $ps.Streams.Error.Count -gt 0) {
      throw $ps.Streams.Error[0]
    }
    if ($res.Count -eq 0) { return $null }
    if ($res.Count -eq 1) { return $res[0] }
    return $res
  } finally {
    $ps.Dispose()
    $rs.Dispose()
  }
}

function Get-DisplayList {
  $list = [System.Collections.Generic.List[hashtable]]::new()
  $screens = [System.Windows.Forms.Screen]::AllScreens
  for ($i = 0; $i -lt $screens.Length; $i++) {
    $sc = $screens[$i]
    $b = $sc.Bounds
    $wa = $sc.WorkingArea
    [uint32]$dx = 96; [uint32]$dy = 96
    try {
      $cx = [int]($b.Left + [Math]::Floor($b.Width / 2))
      $cy = [int]($b.Top + [Math]::Floor($b.Height / 2))
      $rc = [int[]]@($cx, $cy, ($cx + 1), ($cy + 1))
      $hMon = [AncillaNative]::MonitorFromRect($rc, [uint32]2)
      if ($hMon -ne [IntPtr]::Zero) {
        [void][AncillaNative]::GetDpiForMonitor($hMon, 0, [ref]$dx, [ref]$dy)
      }
    } catch {}
    $scale = [Math]::Max(1.0, [double]$dx / 96.0)
    $list.Add(@{
      id = "display-$i"
      name = [string]$sc.DeviceName
      primary = [bool]$sc.Primary
      bounds = @{ x = [int]$b.Left; y = [int]$b.Top; width = [int]$b.Width; height = [int]$b.Height }
      workArea = @{ x = [int]$wa.Left; y = [int]$wa.Top; width = [int]$wa.Width; height = [int]$wa.Height }
      scaleFactor = $scale
      width = [int]$b.Width
      height = [int]$b.Height
      dpi = [int]$dx
    })
  }
  return ,$list.ToArray()
}

function Get-WindowList {
  $null = Get-DisplayList
  $fg = [AncillaNative]::GetForegroundWindow()
  $wins = [System.Collections.Generic.List[hashtable]]::new()
  $seen = [System.Collections.Generic.HashSet[int64]]::new()
  $hWnd = [AncillaNative]::GetTopWindow([IntPtr]::Zero)
  $guard = 0
  while ($hWnd -ne [IntPtr]::Zero -and $guard -lt 4096) {
    $guard++
    $key = $hWnd.ToInt64()
    if (-not $seen.Add($key)) { break }
    if ([AncillaNative]::IsWindowVisible($hWnd)) {
      $cloaked = New-Object int[] 1
      $isCloaked = ([AncillaNative]::DwmGetWindowAttribute($hWnd, 14, $cloaked, 4) -eq 0 -and $cloaked[0] -ne 0)
      if (-not $isCloaked) {
        $len = [AncillaNative]::GetWindowTextLength($hWnd)
        if ($len -gt 0) {
          $sb = New-Object System.Text.StringBuilder ($len + 1)
          [void][AncillaNative]::GetWindowText($hWnd, $sb, $sb.Capacity)
          $title = $sb.ToString()
          $rect = New-Object int[] 4
          if ([AncillaNative]::DwmGetWindowAttribute($hWnd, 9, $rect, 16) -ne 0) {
            [void][AncillaNative]::GetWindowRect($hWnd, $rect)
          }
          $w = $rect[2] - $rect[0]
          $h = $rect[3] - $rect[1]
          if ($w -gt 0 -and $h -gt 0) {
            [uint32]$winPid = 0
            [void][AncillaNative]::GetWindowThreadProcessId($hWnd, [ref]$winPid)
            $st = Get-ProcessStartTimeMs $winPid
            $appName = $title
            try { $appName = (Get-Process -Id $winPid -ErrorAction Stop).ProcessName } catch {}
            $wins.Add(@{
              id = ("0x{0:x}" -f $key)
              title = $title
              appName = $appName
              pid = [int]$winPid
              startTime = $st
              bounds = @{ x = $rect[0]; y = $rect[1]; width = $w; height = $h }
              focused = ($hWnd -eq $fg)
              minimized = [AncillaNative]::IsIconic($hWnd)
              maximized = [AncillaNative]::IsZoomed($hWnd)
              visible = (-not [AncillaNative]::IsIconic($hWnd))
            })
          }
        }
      }
    }
    $hWnd = [AncillaNative]::GetWindow($hWnd, [uint32]2)
  }
  return ,$wins.ToArray()
}

function Capture-Screen($p) {
  $x = [int]$p.x; $y = [int]$p.y; $w = [int]$p.width; $h = [int]$p.height
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $ms = New-Object System.IO.MemoryStream
  try {
    $op = [System.Drawing.CopyPixelOperation]::SourceCopy -bor [System.Drawing.CopyPixelOperation]::CaptureBlt
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)), $op)
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    return @{
      width = $w
      height = $h
      bufferBase64 = [Convert]::ToBase64String($ms.ToArray())
      mimeType = "image/png"
    }
  } catch [System.ComponentModel.Win32Exception] {
    throw "screen_capture_blocked: $($_.Exception.Message)"
  } finally {
    $ms.Dispose()
    $g.Dispose()
    $bmp.Dispose()
  }
}

function Write-ExtraInfo([byte[]]$buf, [int]$offset) {
  $tagBytes = if ($script:PtrSize -eq 8) { [BitConverter]::GetBytes([uint64]$script:InputTag) } else { [BitConverter]::GetBytes([uint32]$script:InputTag) }
  [Buffer]::BlockCopy($tagBytes, 0, $buf, $offset, $tagBytes.Length)
}

function Write-MouseInput([byte[]]$buf, [int]$baseOffset, [int]$nx, [int]$ny, [uint32]$mData, [uint32]$dwFlags) {
  $is64 = ($script:PtrSize -eq 8)
  $u = if ($is64) { 8 } else { 4 }
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint32]0), 0, $buf, $baseOffset + 0, 4)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([int]$nx), 0, $buf, $baseOffset + $u + 0, 4)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([int]$ny), 0, $buf, $baseOffset + $u + 4, 4)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint32]$mData), 0, $buf, $baseOffset + $u + 8, 4)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint32]$dwFlags), 0, $buf, $baseOffset + $u + 12, 4)
  Write-ExtraInfo $buf ($baseOffset + $(if ($is64) { 32 } else { 24 }))
}

function Write-KeyInput([byte[]]$buf, [int]$baseOffset, [uint16]$vk, [uint16]$scan, [uint32]$dwFlags) {
  $is64 = ($script:PtrSize -eq 8)
  $u = if ($is64) { 8 } else { 4 }
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint32]1), 0, $buf, $baseOffset + 0, 4)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint16]$vk), 0, $buf, $baseOffset + $u + 0, 2)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint16]$scan), 0, $buf, $baseOffset + $u + 2, 2)
  [Buffer]::BlockCopy([BitConverter]::GetBytes([uint32]$dwFlags), 0, $buf, $baseOffset + $u + 4, 4)
  Write-ExtraInfo $buf ($baseOffset + $(if ($is64) { 24 } else { 16 }))
}

function Send-MouseAbs($x, $y, $flags, $mouseData = 0) {
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $vx = $vs.Left
  $vy = $vs.Top
  $vw = [Math]::Max(1, $vs.Width)
  $vh = [Math]::Max(1, $vs.Height)
  $nx = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round(($x - $vx + 0.5) * 65535.0 / $vw)))
  $ny = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round(($y - $vy + 0.5) * 65535.0 / $vh)))
  $mData = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$mouseData), 0)
  $dwFlags = [uint32]($flags -bor 0x8000 -bor 0x4000)
  $buf = New-Object byte[] $script:InputCbSize
  Write-MouseInput $buf 0 $nx $ny $mData $dwFlags
  [void][AncillaNative]::SendInput(1, $buf, $script:InputCbSize)
}

function Send-KeyVk([uint16]$vk, [bool]$up, [bool]$ext) {
  $flags = [uint32]0
  if ($up) { $flags = $flags -bor 2 }
  if ($ext) { $flags = $flags -bor 1 }
  $buf = New-Object byte[] $script:InputCbSize
  Write-KeyInput $buf 0 $vk 0 $flags
  [void][AncillaNative]::SendInput(1, $buf, $script:InputCbSize)
}

function Send-UnicodeChar([uint16]$ch) {
  $buf = New-Object byte[] (2 * $script:InputCbSize)
  Write-KeyInput $buf 0 0 $ch 4
  Write-KeyInput $buf $script:InputCbSize 0 $ch 6
  [void][AncillaNative]::SendInput(2, $buf, $script:InputCbSize)
}

$script:axCache = @{}

function Query-Ax($p) {
  $hwnd = [IntPtr]::Zero
  if ($p.windowId) {
    $hwnd = [IntPtr]([Convert]::ToInt64([string]$p.windowId, 16))
  } else {
    $hwnd = [AncillaNative]::GetForegroundWindow()
  }
  if ($hwnd -eq [IntPtr]::Zero) { return @{ app = "Desktop"; pid = 0; elements = @() } }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  $tableId = [string]$p.tableId
  $nodeMap = @{}
  $els = [System.Collections.Generic.List[hashtable]]::new()
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $q = [System.Collections.Generic.Queue[object]]::new()
  $q.Enqueue(@{ el = $root; parent = $null; depth = 0; path = "0" })
  while ($q.Count -gt 0 -and $els.Count -lt 400) {
    $cur = $q.Dequeue()
    $el = $cur.el
    $depth = $cur.depth
    $path = $cur.path
    try {
      $c = $el.Current
      $isPw = [bool]$c.IsPassword
      $role = ($c.ControlType.ProgrammaticName -replace '^ControlType\\.', '')
      $r = $c.BoundingRectangle
      $bx = if ([double]::IsInfinity($r.X) -or [double]::IsNaN($r.X)) { 0 } else { [int][Math]::Round($r.X) }
      $by = if ([double]::IsInfinity($r.Y) -or [double]::IsNaN($r.Y)) { 0 } else { [int][Math]::Round($r.Y) }
      $bw = if ([double]::IsInfinity($r.Width) -or [double]::IsNaN($r.Width)) { 0 } else { [int][Math]::Round($r.Width) }
      $bh = if ([double]::IsInfinity($r.Height) -or [double]::IsNaN($r.Height)) { 0 } else { [int][Math]::Round($r.Height) }
      $actions = [System.Collections.Generic.List[string]]::new()
      $val = $null
      if (-not $isPw) {
        $pat = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $actions.Add("press") }
        if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $actions.Add("toggle") }
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) {
          $actions.Add("type")
          try { $val = [string]$pat.Current.Value } catch {}
        }
      }
      $nodeMap[$path] = $el
      $item = @{
        ref = $els.Count + 1
        nodeId = $path
        role = $role
        name = [string]$c.Name
        bounds = @{ x = $bx; y = $by; width = $bw; height = $bh }
        enabled = [bool]$c.IsEnabled
        focused = [bool]$c.HasKeyboardFocus
        visible = (-not [bool]$c.IsOffscreen) -and ($bw -gt 0 -and $bh -gt 0)
        actionable = ($actions.Count -gt 0)
      }
      if ($cur.parent) { $item["parentId"] = $cur.parent }
      if ($isPw) { $item["isPassword"] = $true }
      if ($null -ne $val) { $item["value"] = $val }
      if ($actions.Count -gt 0) { $item["actions"] = $actions.ToArray() }
      $els.Add($item)
      if (-not $isPw -and $depth -lt 25) {
        $child = $walker.GetFirstChild($el)
        $ci = 0
        while ($null -ne $child -and $els.Count -lt 400) {
          $q.Enqueue(@{ el = $child; parent = $path; depth = $depth + 1; path = "$path.$ci" })
          $child = $walker.GetNextSibling($child)
          $ci++
        }
      }
    } catch {}
  }
  $script:axCache[$tableId] = $nodeMap
  return @{ app = "WindowsApp"; pid = [int]$root.Current.ProcessId; windowTitle = [string]$root.Current.Name; elements = $els.ToArray() }
}

function Resolve-Vk([string]$name) {
  if ($name -eq " ") { return @{ vk = [uint16]0x20; ext = $false } }
  switch ($name.Trim().ToLowerInvariant()) {
    "ctrl" { return @{ vk = [uint16]0xA2; ext = $false } }
    "control" { return @{ vk = [uint16]0xA2; ext = $false } }
    "shift" { return @{ vk = [uint16]0xA0; ext = $false } }
    "alt" { return @{ vk = [uint16]0xA4; ext = $false } }
    "option" { return @{ vk = [uint16]0xA4; ext = $false } }
    "meta" { return @{ vk = [uint16]0x5B; ext = $true } }
    "win" { return @{ vk = [uint16]0x5B; ext = $true } }
    "super" { return @{ vk = [uint16]0x5B; ext = $true } }
    "cmd" { return @{ vk = [uint16]0x5B; ext = $true } }
    "return" { return @{ vk = [uint16]0x0D; ext = $false } }
    "enter" { return @{ vk = [uint16]0x0D; ext = $false } }
    "tab" { return @{ vk = [uint16]0x09; ext = $false } }
    "backspace" { return @{ vk = [uint16]0x08; ext = $false } }
    "escape" { return @{ vk = [uint16]0x1B; ext = $false } }
    "esc" { return @{ vk = [uint16]0x1B; ext = $false } }
    "space" { return @{ vk = [uint16]0x20; ext = $false } }
    "pageup" { return @{ vk = [uint16]0x21; ext = $true } }
    "page_up" { return @{ vk = [uint16]0x21; ext = $true } }
    "pagedown" { return @{ vk = [uint16]0x22; ext = $true } }
    "page_down" { return @{ vk = [uint16]0x22; ext = $true } }
    "end" { return @{ vk = [uint16]0x23; ext = $true } }
    "home" { return @{ vk = [uint16]0x24; ext = $true } }
    "left" { return @{ vk = [uint16]0x25; ext = $true } }
    "arrowleft" { return @{ vk = [uint16]0x25; ext = $true } }
    "up" { return @{ vk = [uint16]0x26; ext = $true } }
    "arrowup" { return @{ vk = [uint16]0x26; ext = $true } }
    "right" { return @{ vk = [uint16]0x27; ext = $true } }
    "arrowright" { return @{ vk = [uint16]0x27; ext = $true } }
    "down" { return @{ vk = [uint16]0x28; ext = $true } }
    "arrowdown" { return @{ vk = [uint16]0x28; ext = $true } }
    "insert" { return @{ vk = [uint16]0x2D; ext = $true } }
    "delete" { return @{ vk = [uint16]0x2E; ext = $true } }
    "del" { return @{ vk = [uint16]0x2E; ext = $true } }
    "f1" { return @{ vk = [uint16]0x70; ext = $false } }
    "f2" { return @{ vk = [uint16]0x71; ext = $false } }
    "f3" { return @{ vk = [uint16]0x72; ext = $false } }
    "f4" { return @{ vk = [uint16]0x73; ext = $false } }
    "f5" { return @{ vk = [uint16]0x74; ext = $false } }
    "f6" { return @{ vk = [uint16]0x75; ext = $false } }
    "f7" { return @{ vk = [uint16]0x76; ext = $false } }
    "f8" { return @{ vk = [uint16]0x77; ext = $false } }
    "f9" { return @{ vk = [uint16]0x78; ext = $false } }
    "f10" { return @{ vk = [uint16]0x79; ext = $false } }
    "f11" { return @{ vk = [uint16]0x7A; ext = $false } }
    "f12" { return @{ vk = [uint16]0x7B; ext = $false } }
    default {
      $trimmed = $name.Trim()
      if ($trimmed.Length -eq 1) {
        $ch = [int][char]::ToUpperInvariant($trimmed[0])
        if (($ch -ge 0x30 -and $ch -le 0x39) -or ($ch -ge 0x41 -and $ch -le 0x5A)) {
          return @{ vk = [uint16]$ch; ext = $false }
        }
      }
      return $null
    }
  }
}

function Invoke-AxAction($p) {
  $tid = [string]$p.tableId
  $nid = [string]$p.nodeId
  if (-not $script:axCache.ContainsKey($tid) -or -not $script:axCache[$tid].ContainsKey($nid)) {
    return @{ ok = $false; errorCode = "stale_target"; error = "UIA element is no longer cached" }
  }
  $el = $script:axCache[$tid][$nid]
  try {
    $c = $el.Current
    if ($c.IsPassword) { return @{ ok = $false; errorCode = "secure_element_blocked"; error = "Secure element blocked" } }
    if (-not $c.IsEnabled) { return @{ ok = $false; errorCode = "element_disabled"; error = "Target UIA element is disabled" } }
    if ($p.kind -eq "ax_focus") {
      $el.SetFocus()
      return @{ ok = $true }
    }
    if ($p.kind -eq "ax_press") {
      $pat = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke(); return @{ ok = $true } }
      if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) { $pat.Toggle(); return @{ ok = $true } }
      if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pat)) { $pat.Select(); return @{ ok = $true } }
      return @{ ok = $false; errorCode = "ax_focus_failed"; error = "No invoke/toggle/select pattern" }
    }
    if ($p.kind -eq "ax_type") {
      $el.SetFocus()
      $pat = $null
      $txt = [string]$p.text
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat) -and -not $pat.Current.IsReadOnly) {
        $existing = if ($p.clearFirst) { "" } else { [string]$pat.Current.Value }
        $pat.SetValue($existing + $txt)
        if ($p.submit) { Send-KeyVk 0x0D $false $false; Send-KeyVk 0x0D $true $false }
        return @{ ok = $true }
      }
      if ($p.axOnly) { return @{ ok = $false; errorCode = "ax_focus_failed"; error = "UIA ValuePattern unavailable" } }
      if ($p.clearFirst) { Send-KeyVk 0xA2 $false $false; Send-KeyVk 0x41 $false $false; Send-KeyVk 0x41 $true $false; Send-KeyVk 0xA2 $true $false; Send-KeyVk 0x08 $false $false; Send-KeyVk 0x08 $true $false }
      foreach ($cu in $txt.ToCharArray()) { Send-UnicodeChar ([uint16]$cu) }
      if ($p.submit) { Send-KeyVk 0x0D $false $false; Send-KeyVk 0x0D $true $false }
      return @{ ok = $true }
    }
    return @{ ok = $false; errorCode = "unsupported_action"; error = "Unknown AX action" }
  } catch {
    return @{ ok = $false; errorCode = "stale_target"; error = $_.Exception.Message }
  }
}

function Invoke-ManageWindow($p) {
  $wins = Get-WindowList
  $target = $null
  if ($p.op -eq "focus") {
    foreach ($w in $wins) {
      if (($p.windowId -and $w.id -eq $p.windowId) -or ($null -ne $p.pid -and $w.pid -eq [int]$p.pid) -or ($p.title -and $w.title -like "*$($p.title)*") -or ($p.appName -and $w.appName -like "*$($p.appName)*")) {
        $target = $w; break
      }
    }
    if (-not $target) { return @{ ok = $false } }
    $hwnd = [IntPtr]([Convert]::ToInt64([string]$target.id, 16))
    if ([AncillaNative]::IsIconic($hwnd)) { [void][AncillaNative]::ShowWindow($hwnd, 9) }
    $fg = [AncillaNative]::GetForegroundWindow()
    [uint32]$dummy = 0
    $fgTid = [AncillaNative]::GetWindowThreadProcessId($fg, [ref]$dummy)
    $curTid = [AncillaNative]::GetCurrentThreadId()
    if ($fgTid -ne $curTid) { [void][AncillaNative]::AttachThreadInput($curTid, $fgTid, $true) }
    [void][AncillaNative]::SetForegroundWindow($hwnd)
    [void][AncillaNative]::BringWindowToTop($hwnd)
    if ($fgTid -ne $curTid) { [void][AncillaNative]::AttachThreadInput($curTid, $fgTid, $false) }
    $target["focused"] = $true
    return $target
  }
  $hwnd = [IntPtr]([Convert]::ToInt64([string]$p.windowId, 16))
  foreach ($w in $wins) { if ($w.id -eq $p.windowId) { $target = $w; break } }
  if (-not $target) { return @{ ok = $false } }
  if ($p.op -eq "move_resize") {
    [void][AncillaNative]::SetWindowPos($hwnd, [IntPtr]::Zero, [int][Math]::Round($p.x), [int][Math]::Round($p.y), [int][Math]::Round($p.width), [int][Math]::Round($p.height), 0x0014)
    $target["bounds"] = @{ x = [int][Math]::Round($p.x); y = [int][Math]::Round($p.y); width = [int][Math]::Round($p.width); height = [int][Math]::Round($p.height) }
    return $target
  }
  if ($p.op -eq "state") {
    if ($p.state -eq "minimize") { [void][AncillaNative]::ShowWindow($hwnd, 6); $target["minimized"] = $true; $target["visible"] = $false }
    elseif ($p.state -eq "maximize") { [void][AncillaNative]::ShowWindow($hwnd, 3); $target["maximized"] = $true; $target["minimized"] = $false; $target["visible"] = $true }
    elseif ($p.state -eq "restore") { [void][AncillaNative]::ShowWindow($hwnd, 9); $target["minimized"] = $false; $target["maximized"] = $false; $target["visible"] = $true }
    elseif ($p.state -eq "close") { [void][AncillaNative]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); return @{ ok = $true } }
    return $target
  }
  return @{ ok = $false }
}

Write-Ndjson @{ ready = $true; capabilities = @{ ax = $true; hid = $true; screenCapture = $true; clipboard = $true; windowManage = $true; multiDisplay = ((Get-DisplayList).Length -gt 1); displayServer = "win32" } }

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = $null
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req.id
    $op = $req.op
    $p = $req.params
    if ($op -eq "shutdown") { Write-Ndjson @{ id = $reqId; ok = $true; result = @{ shutdown = $true } }; break }
    elseif ($op -eq "capabilities") {
      $ds = Get-DisplayList
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ax = $true; hid = $true; screenCapture = $true; clipboard = $true; windowManage = $true; multiDisplay = ($ds.Length -gt 1); displayServer = "win32" } }
    }
    elseif ($op -eq "list_displays") { Write-Ndjson @{ id = $reqId; ok = $true; result = @{ displays = (Get-DisplayList) } } }
    elseif ($op -eq "observe_screen") { Write-Ndjson @{ id = $reqId; ok = $true; result = (Capture-Screen $p) } }
    elseif ($op -eq "list_windows") { Write-Ndjson @{ id = $reqId; ok = $true; result = @{ windows = (Get-WindowList) } } }
    elseif ($op -eq "manage_window") { Write-Ndjson @{ id = $reqId; ok = $true; result = (Invoke-ManageWindow $p) } }
    elseif ($op -eq "query_ax") { Write-Ndjson @{ id = $reqId; ok = $true; result = (Query-Ax $p) } }
    elseif ($op -eq "ax_action") { Write-Ndjson @{ id = $reqId; ok = $true; result = (Invoke-AxAction $p) } }
    elseif ($op -eq "hid_move") {
      Send-MouseAbs $p.x $p.y 0x0001
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_click") {
      if ($null -ne $p.x -and $null -ne $p.y) { $cx = [double]$p.x; $cy = [double]$p.y; Send-MouseAbs $cx $cy 0x0001 }
      else { $pt = [System.Windows.Forms.Cursor]::Position; $cx = [double]$pt.X; $cy = [double]$pt.Y }
      $dn = 0x0002; $up = 0x0004
      if ($p.button -eq "right") { $dn = 0x0008; $up = 0x0010 }
      elseif ($p.button -eq "middle") { $dn = 0x0020; $up = 0x0040 }
      $modVks = @()
      foreach ($m in ($p.modifiers)) { $mv = Resolve-Vk ([string]$m); if ($mv) { $modVks += $mv; Send-KeyVk $mv.vk $false $mv.ext } }
      $cnt = [Math]::Max(1, [Math]::Min(3, [int]($p.count)))
      for ($i = 0; $i -lt $cnt; $i++) { Send-MouseAbs $cx $cy $dn; Send-MouseAbs $cx $cy $up }
      for ($i = $modVks.Count - 1; $i -ge 0; $i--) { Send-KeyVk $modVks[$i].vk $true $modVks[$i].ext }
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_hold_mouse") {
      if ($null -ne $p.x -and $null -ne $p.y) { $cx = [double]$p.x; $cy = [double]$p.y }
      else { $pt = [System.Windows.Forms.Cursor]::Position; $cx = [double]$pt.X; $cy = [double]$pt.Y }
      $dn = if ($p.button -eq "right") { 0x0008 } elseif ($p.button -eq "middle") { 0x0020 } else { 0x0002 }
      Send-MouseAbs $cx $cy ($dn -bor 0x0001)
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_release_mouse") {
      if ($null -ne $p.x -and $null -ne $p.y) { $cx = [double]$p.x; $cy = [double]$p.y }
      else { $pt = [System.Windows.Forms.Cursor]::Position; $cx = [double]$pt.X; $cy = [double]$pt.Y }
      $up = if ($p.button -eq "right") { 0x0010 } elseif ($p.button -eq "middle") { 0x0040 } else { 0x0004 }
      Send-MouseAbs $cx $cy ($up -bor 0x0001)
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_drag") {
      $dn = if ($p.button -eq "right") { 0x0008 } elseif ($p.button -eq "middle") { 0x0020 } else { 0x0002 }
      $up = if ($p.button -eq "right") { 0x0010 } elseif ($p.button -eq "middle") { 0x0040 } else { 0x0004 }
      $steps = [Math]::Max(2, [Math]::Min(60, [int]$p.steps))
      $sleepMs = [Math]::Max(0, [int]([double]$p.durationMs / $steps))
      Send-MouseAbs $p.fromX $p.fromY ($dn -bor 0x0001)
      for ($i = 1; $i -le $steps; $i++) {
        $t = $i / [double]$steps
        Send-MouseAbs ($p.fromX + ($p.toX - $p.fromX) * $t) ($p.fromY + ($p.toY - $p.fromY) * $t) 0x0001
        if ($sleepMs -gt 0) { Start-Sleep -Milliseconds $sleepMs }
      }
      Send-MouseAbs $p.toX $p.toY $up
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_scroll") {
      if ($null -ne $p.x -and $null -ne $p.y) { $cx = [double]$p.x; $cy = [double]$p.y }
      else { $pt = [System.Windows.Forms.Cursor]::Position; $cx = [double]$pt.X; $cy = [double]$pt.Y }
      $clicks = [Math]::Max(1, [int]$p.clicks)
      if ([int]$p.dy -ne 0) { Send-MouseAbs $cx $cy 0x0800 ([int][Math]::Round(-[double]$p.dy * $clicks * 120)) }
      if ([int]$p.dx -ne 0) { Send-MouseAbs $cx $cy 0x1000 ([int][Math]::Round([double]$p.dx * $clicks * 120)) }
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_press_key") {
      $modVks = @()
      foreach ($m in ($p.modifiers)) { $mv = Resolve-Vk ([string]$m); if ($mv) { $modVks += $mv; Send-KeyVk $mv.vk $false $mv.ext } }
      $rep = [Math]::Max(1, [Math]::Min(100, [int]$p.repeat))
      if ($p.vk) {
        for ($r = 0; $r -lt $rep; $r++) { Send-KeyVk ([uint16]$p.vk) $false ([bool]$p.ext); Send-KeyVk ([uint16]$p.vk) $true ([bool]$p.ext) }
      } else {
        for ($r = 0; $r -lt $rep; $r++) { foreach ($cu in ([string]$p.key).ToCharArray()) { Send-UnicodeChar ([uint16]$cu) } }
      }
      for ($i = $modVks.Count - 1; $i -ge 0; $i--) { Send-KeyVk $modVks[$i].vk $true $modVks[$i].ext }
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_hold_key") {
      Send-KeyVk ([uint16]$p.vk) $false ([bool]$p.ext)
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_release_key") {
      Send-KeyVk ([uint16]$p.vk) $true ([bool]$p.ext)
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_type_text") {
      $txt = [string]$p.text
      if ($p.clearFirst) { Send-KeyVk 0xA2 $false $false; Send-KeyVk 0x41 $false $false; Send-KeyVk 0x41 $true $false; Send-KeyVk 0xA2 $true $false; Send-KeyVk 0x08 $false $false; Send-KeyVk 0x08 $true $false }
      if ($p.pasteFastPath -and $txt.Length -gt 64) {
        $prev = Invoke-Sta { if ([System.Windows.Forms.Clipboard]::ContainsText()) { return [System.Windows.Forms.Clipboard]::GetText() }; return $null }
        try {
          [void](Invoke-Sta { param($t) [System.Windows.Forms.Clipboard]::SetText([string]$t) } $txt)
          Send-KeyVk 0xA2 $false $false; Send-KeyVk 0x56 $false $false; Send-KeyVk 0x56 $true $false; Send-KeyVk 0xA2 $true $false
          Start-Sleep -Milliseconds 30
        } finally {
          if ($null -ne $prev) { [void](Invoke-Sta { param($t) [System.Windows.Forms.Clipboard]::SetText([string]$t) } $prev) }
        }
      } else {
        $norm = $txt -replace "\\r\\n", "\`n"
        foreach ($cu in $norm.ToCharArray()) {
          if ($cu -eq [char]"\`n") { Send-KeyVk 0x0D $false $false; Send-KeyVk 0x0D $true $false }
          else { Send-UnicodeChar ([uint16]$cu) }
        }
      }
      if ($p.submit) { Send-KeyVk 0x0D $false $false; Send-KeyVk 0x0D $true $false }
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "hid_release_all") {
      $mb = [System.Windows.Forms.Control]::MouseButtons
      $leftHeld = (($mb -band [System.Windows.Forms.MouseButtons]::Left) -ne [System.Windows.Forms.MouseButtons]::None) -or ($p.buttons -contains "left")
      $rightHeld = (($mb -band [System.Windows.Forms.MouseButtons]::Right) -ne [System.Windows.Forms.MouseButtons]::None) -or ($p.buttons -contains "right")
      $midHeld = (($mb -band [System.Windows.Forms.MouseButtons]::Middle) -ne [System.Windows.Forms.MouseButtons]::None) -or ($p.buttons -contains "middle")
      $heldMouse = $leftHeld -or $rightHeld -or $midHeld
      $pt = [System.Windows.Forms.Cursor]::Position
      $rx = [double]$pt.X; $ry = [double]$pt.Y
      if ($heldMouse -and $p.dragOrigin) {
        $rx = [double]$p.dragOrigin.x; $ry = [double]$p.dragOrigin.y
        Send-MouseAbs $rx $ry 0x0001
      }
      if ($leftHeld) { Send-MouseAbs $rx $ry 0x0004 }
      if ($rightHeld) { Send-MouseAbs $rx $ry 0x0010 }
      if ($midHeld) { Send-MouseAbs $rx $ry 0x0040 }
      if ($p.keys) {
        for ($i = $p.keys.Count - 1; $i -ge 0; $i--) {
          $kItem = $p.keys[$i]
          $kv = $null
          if ($kItem -is [string]) {
            $kv = Resolve-Vk $kItem
          } elseif ($null -ne $kItem.vk) {
            $kv = @{ vk = [uint16]$kItem.vk; ext = [bool]$kItem.ext }
          } elseif ($null -ne $kItem.key) {
            $kv = Resolve-Vk ([string]$kItem.key)
          }
          if ($kv) { Send-KeyVk $kv.vk $true $kv.ext }
        }
      }
      foreach ($vk in @(0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C)) {
        Send-KeyVk ([uint16]$vk) $true ($vk -eq 0x5B -or $vk -eq 0x5C)
      }
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
    }
    elseif ($op -eq "clipboard_read") {
      $res = Invoke-Sta {
        param($p)
        if ($p.kind -eq "image" -or ($p.kind -eq "auto" -and [System.Windows.Forms.Clipboard]::ContainsImage() -and -not [System.Windows.Forms.Clipboard]::ContainsText())) {
          if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { return @{ kind = "empty" } }
          $img = [System.Windows.Forms.Clipboard]::GetImage()
          $ms = New-Object System.IO.MemoryStream
          try {
            $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            return @{ kind = "image"; imageBase64 = [Convert]::ToBase64String($ms.ToArray()); mimeType = "image/png"; width = $img.Width; height = $img.Height }
          } finally { $ms.Dispose(); $img.Dispose() }
        }
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
          return @{ kind = "text"; text = [System.Windows.Forms.Clipboard]::GetText() }
        }
        return @{ kind = "empty" }
      } $p
      Write-Ndjson @{ id = $reqId; ok = $true; result = $res }
    }
    elseif ($op -eq "clipboard_write") {
      $res = Invoke-Sta {
        param($p)
        if ($p.kind -eq "text") {
          [System.Windows.Forms.Clipboard]::SetText([string]$p.text)
          return @{ ok = $true }
        }
        if ($p.kind -eq "image") {
          $bytes = [Convert]::FromBase64String([string]$p.imageBase64)
          $ms = New-Object System.IO.MemoryStream(,$bytes)
          try {
            $img = [System.Drawing.Image]::FromStream($ms)
            [System.Windows.Forms.Clipboard]::SetImage($img)
            return @{ ok = $true }
          } finally { $ms.Dispose() }
        }
        return @{ ok = $false }
      } $p
      Write-Ndjson @{ id = $reqId; ok = $true; result = $res }
    }
    elseif ($op -eq "open_target") {
      $spArgs = @{ FilePath = [string]$p.target; PassThru = $true }
      if ($p.args -and $p.args.Count -gt 0 -and ([string]$p.target) -notmatch '^(?i)(https?|mailto):') { $spArgs["ArgumentList"] = [string[]]$p.args }
      $proc = Start-Process @spArgs
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true; pid = [int]$proc.Id; title = [string]$p.target } }
    }
    elseif ($op -eq "list_processes") {
      $procs = @(Get-CimInstance Win32_Process | ForEach-Object {
        $st = Get-ProcessStartTimeMs ([uint32]$_.ProcessId)
        if ($st -le 0 -and $_.CreationDate) { $st = [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() }
        @{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; command = $(if ($_.CommandLine) { [string]$_.CommandLine } else { [string]$_.Name }); memoryBytes = [int64]$_.WorkingSetSize; startTime = $st; status = "running" }
      })
      Write-Ndjson @{ id = $reqId; ok = $true; result = @{ processes = $procs } }
    }
    elseif ($op -eq "signal_process") {
      $pidNum = [int]$p.pid
      if ($pidNum -le 4) { Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $false; error = "protected_pid" } } }
      else {
        Stop-Process -Id $pidNum -Force -ErrorAction Stop
        Write-Ndjson @{ id = $reqId; ok = $true; result = @{ ok = $true } }
      }
    }
    else {
      throw "Unknown worker operation: $op"
    }
  } catch {
    Write-Ndjson @{ id = $reqId; ok = $false; error = @{ code = "worker_error"; message = $_.Exception.Message } }
  }
}
`;
}

const WINDOWS_VK_MAP: Record<string, { vk: number; ext?: boolean }> = {
  backspace: { vk: 0x08 },
  tab: { vk: 0x09 },
  return: { vk: 0x0d },
  enter: { vk: 0x0d },
  shift: { vk: 0xa0 },
  ctrl: { vk: 0xa2 },
  control: { vk: 0xa2 },
  alt: { vk: 0xa4 },
  option: { vk: 0xa4 },
  escape: { vk: 0x1b },
  esc: { vk: 0x1b },
  space: { vk: 0x20 },
  " ": { vk: 0x20 },
  pageup: { vk: 0x21, ext: true },
  page_up: { vk: 0x21, ext: true },
  pagedown: { vk: 0x22, ext: true },
  page_down: { vk: 0x22, ext: true },
  end: { vk: 0x23, ext: true },
  home: { vk: 0x24, ext: true },
  left: { vk: 0x25, ext: true },
  arrowleft: { vk: 0x25, ext: true },
  up: { vk: 0x26, ext: true },
  arrowup: { vk: 0x26, ext: true },
  right: { vk: 0x27, ext: true },
  arrowright: { vk: 0x27, ext: true },
  down: { vk: 0x28, ext: true },
  arrowdown: { vk: 0x28, ext: true },
  insert: { vk: 0x2d, ext: true },
  delete: { vk: 0x2e, ext: true },
  del: { vk: 0x2e, ext: true },
  win: { vk: 0x5b, ext: true },
  meta: { vk: 0x5b, ext: true },
  super: { vk: 0x5b, ext: true },
  cmd: { vk: 0x5b, ext: true },
  f1: { vk: 0x70 }, f2: { vk: 0x71 }, f3: { vk: 0x72 }, f4: { vk: 0x73 },
  f5: { vk: 0x74 }, f6: { vk: 0x75 }, f7: { vk: 0x76 }, f8: { vk: 0x77 },
  f9: { vk: 0x78 }, f10: { vk: 0x79 }, f11: { vk: 0x7a }, f12: { vk: 0x7b },
};

export function resolveWindowsVirtualKey(key: string): { vk: number; ext: boolean } | null {
  if (key === " ") return { vk: 0x20, ext: false };
  const k = key.trim().toLowerCase();
  const mapped = WINDOWS_VK_MAP[k];
  if (mapped) return { vk: mapped.vk, ext: Boolean(mapped.ext) };
  if (k.length === 1) {
    const code = k.toUpperCase().charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return { vk: code, ext: false };
    }
  }
  return null;
}

export interface WindowsBackendOptions {
  powershellBin?: string;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  maxBackoffMs?: number;
  spawnWorker?: SpawnWorkerFn;
  execCommand?: ExecCommandFn;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
}

async function defaultWinExec(
  file: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string | Buffer; stderr: string | Buffer; exitCode: number }> {
  try {
    const res = await execFileAsync(file, args, {
      env: opts?.env ?? buildScrubbedEnv(),
      windowsHide: true,
      timeout: opts?.timeoutMs ?? 8000,
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: typeof e.code === "number" ? e.code : 1 };
  }
}

interface PendingRpc {
  resolve: (v: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  abortHandler?: () => void;
  signal?: AbortSignal;
}

export class WindowsMachineBackend implements MachineBackend {
  readonly name = "windows";

  private readonly opts: WindowsBackendOptions;
  private readonly spawnWorkerFn: SpawnWorkerFn;
  private readonly execCommandFn: ExecCommandFn;
  private readonly nowMsFn: () => number;

  private worker: WorkerChildLike | null = null;
  private workerStartPromise: Promise<void> | null = null;
  private workerScriptDir: string | null = null;
  private workerReadyAt = 0;
  private crashCount = 0;
  private disposed = false;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private stdoutBuf = "";
  private stderrTail = "";
  private cachedCapabilities: MachineBackendCapabilities | null = null;

  private frameSeq = 0;
  private axSeq = 0;
  private tableEpoch = 1;
  private cachedDisplays: DisplayInfo[] = [];
  private readonly lastAxSnapshotByWindow = new Map<string, AxSnapshot>();
  private readonly lastAxHashByTable = new Map<string, { filterKey: string; hash: string }>();
  private readonly heldButtons = new Set<MouseButton>();
  private dragOrigin: Point | null = null;
  private readonly heldKeys: string[] = [];

  constructor(opts: WindowsBackendOptions = {}) {
    this.opts = opts;
    this.spawnWorkerFn =
      opts.spawnWorker ??
      ((cmd, args, spawnOpts) =>
        nodeSpawn(cmd, args, { ...spawnOpts, windowsHide: true } as Parameters<typeof nodeSpawn>[2]) as unknown as ChildProcess as unknown as WorkerChildLike);
    this.execCommandFn = opts.execCommand ?? defaultWinExec;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
  }

  private cleanupWorkerScriptDir(): void {
    const dir = this.workerScriptDir;
    this.workerScriptDir = null;
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  private async ensureWorker(): Promise<void> {
    if (this.disposed) throw new Error("WindowsMachineBackend has been disposed");
    if (this.worker && this.worker.exitCode === null) return;
    if (this.workerStartPromise) return await this.workerStartPromise;

    const startPromise = (async () => {
      if (this.crashCount > 0) {
        const delayMs = Math.min(this.opts.maxBackoffMs ?? 5000, 100 * 2 ** (this.crashCount - 1));
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (this.disposed) throw new Error("WindowsMachineBackend has been disposed");

      this.cleanupWorkerScriptDir();
      const scriptDir = fs.mkdtempSync(join(os.tmpdir(), "ancilla-win-w-"));
      fs.chmodSync(scriptDir, 0o700);
      const workerScriptPath = join(scriptDir, "worker.ps1");
      const scriptBody = buildWindowsWorkerScript().replace(/\r\n/g, "\n");
      fs.writeFileSync(workerScriptPath, `\uFEFF${scriptBody}`, { encoding: "utf8", mode: 0o600 });
      this.workerScriptDir = scriptDir;

      const psBin = this.opts.powershellBin ?? "powershell.exe";
      let child: WorkerChildLike;
      try {
        child = this.spawnWorkerFn(
          psBin,
          ["-Sta", "-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-File", workerScriptPath],
          {
            env: buildScrubbedEnv(this.opts.env),
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
      } catch (err) {
        this.cleanupWorkerScriptDir();
        throw err;
      }
      this.worker = child;
      this.stdoutBuf = "";
      this.stderrTail = "";

      await new Promise<void>((resolve, reject) => {
        const startupMs = this.opts.startupTimeoutMs ?? 15_000;
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
            reject(new Error(`Windows worker startup timed out after ${startupMs}ms (${this.stderrTail.trim()})`));
          }
        }, startupMs);

        child.stderr?.on("data", (c: Buffer | string) => {
          this.stderrTail = (this.stderrTail + (typeof c === "string" ? c : c.toString("utf8"))).slice(-2048);
        });

        child.stdout?.on("data", (c: Buffer | string) => {
          this.stdoutBuf += typeof c === "string" ? c : c.toString("utf8");
          while (true) {
            const nl = this.stdoutBuf.indexOf("\n");
            if (nl < 0) break;
            const line = this.stdoutBuf.slice(0, nl).trim();
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
            if (!line) continue;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (msg.ready === true) {
              if (msg.capabilities && typeof msg.capabilities === "object") {
                this.cachedCapabilities = msg.capabilities as MachineBackendCapabilities;
              }
              this.workerReadyAt = this.nowMsFn();
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve();
              }
              continue;
            }
            const id = typeof msg.id === "number" ? msg.id : -1;
            const rpc = this.pending.get(id);
            if (!rpc) continue;
            this.pending.delete(id);
            clearTimeout(rpc.timer);
            if (rpc.abortHandler && rpc.signal) rpc.signal.removeEventListener("abort", rpc.abortHandler);
            if (msg.ok) rpc.resolve(msg.result);
            else {
              const errObj = (msg.error ?? {}) as { message?: string; code?: string };
              const err = new Error(errObj.message || "Windows worker error");
              (err as Error & { code?: string }).code = errObj.code;
              rpc.reject(err);
            }
          }
        });

        child.on("error", (err) => {
          this.handleWorkerExit(child, err.message);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });

        child.on("exit", (code, sig) => {
          const reason = `Windows worker exited (code=${code}, signal=${sig})`;
          this.handleWorkerExit(child, reason);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`${reason}: ${this.stderrTail.trim()}`));
          }
        });
      });
    })();

    this.workerStartPromise = startPromise;
    try {
      await startPromise;
    } catch (err) {
      this.cleanupWorkerScriptDir();
      throw err;
    } finally {
      if (this.workerStartPromise === startPromise) this.workerStartPromise = null;
    }
  }

  private handleWorkerExit(child: WorkerChildLike, reason: string): void {
    if (this.worker === child) {
      this.worker = null;
      this.cleanupWorkerScriptDir();
    }
    if (!this.disposed) {
      const uptime = this.workerReadyAt > 0 ? this.nowMsFn() - this.workerReadyAt : 0;
      this.crashCount = uptime > 10_000 ? 1 : this.crashCount + 1;
    }
    for (const [id, rpc] of this.pending.entries()) {
      clearTimeout(rpc.timer);
      if (rpc.abortHandler && rpc.signal) rpc.signal.removeEventListener("abort", rpc.abortHandler);
      rpc.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private async waitForWorker(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("aborted");
    }
    if (!signal) {
      await this.ensureWorker();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      this.ensureWorker().then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async callWorker<T = Record<string, unknown>>(
    op: string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    if (opts?.signal?.aborted) throw new Error("aborted");
    await this.waitForWorker(opts?.signal);
    if (opts?.signal?.aborted) throw new Error("aborted");
    const w = this.worker;
    if (!w || !w.stdin || w.exitCode !== null) throw new Error("Windows worker is not running");
    const id = this.nextReqId++;
    const timeoutMs = opts?.timeoutMs ?? this.opts.requestTimeoutMs ?? 15_000;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (abortHandler && opts?.signal) opts.signal.removeEventListener("abort", abortHandler);
        reject(new Error(`Windows worker op '${op}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let abortHandler: (() => void) | undefined;
      if (opts?.signal) {
        abortHandler = () => {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        abortHandler,
        signal: opts?.signal,
      });

      try {
        w.stdin!.write(`${JSON.stringify({ id, op, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (abortHandler && opts?.signal) opts.signal.removeEventListener("abort", abortHandler);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getCapabilities(): Promise<MachineBackendCapabilities> {
    try {
      const caps = await this.callWorker<MachineBackendCapabilities>("capabilities");
      this.cachedCapabilities = caps;
      return caps;
    } catch (err) {
      return (
        this.cachedCapabilities ?? {
          ax: false,
          hid: false,
          screenCapture: false,
          clipboard: false,
          windowManage: false,
          multiDisplay: false,
          displayServer: "win32",
          degradedReasons: [err instanceof Error ? err.message : "windows_worker_unavailable"],
        }
      );
    }
  }

  async listDisplays(): Promise<DisplayInfo[]> {
    const res = await this.callWorker<{ displays: DisplayInfo[] }>("list_displays");
    this.cachedDisplays = (res.displays ?? []).map((d) => ({
      ...d,
      bounds: { ...d.bounds },
      ...(d.workArea ? { workArea: { ...d.workArea } } : {}),
    }));
    return this.cachedDisplays.map((d) => ({ ...d, bounds: { ...d.bounds } }));
  }

  private async resolveDisplay(displayId?: string): Promise<DisplayInfo> {
    const displays = this.cachedDisplays.length > 0 ? this.cachedDisplays : await this.listDisplays();
    if (displays.length === 0) throw new Error("No displays available");
    if (displayId) {
      const m = displays.find((d) => d.id === displayId);
      if (m) return m;
    }
    return displays.find((d) => d.primary) ?? displays[0]!;
  }

  async observeScreen(opts: ObserveScreenOptions): Promise<ScreenObservation> {
    const displays = await this.listDisplays();
    const display =
      (opts.displayId ? displays.find((d) => d.id === opts.displayId) : undefined) ??
      displays.find((d) => d.primary) ??
      displays[0];
    if (!display) throw new Error("No active display available for observeScreen");

    const pxPerPtX = display.width / Math.max(1e-6, display.bounds.width);
    const pxPerPtY = display.height / Math.max(1e-6, display.bounds.height);
    const ptPerPxX = display.bounds.width / Math.max(1, display.width);
    const ptPerPxY = display.bounds.height / Math.max(1, display.height);

    let capX = display.bounds.x;
    let capY = display.bounds.y;
    let capW = Math.max(1, Math.round(display.bounds.width));
    let capH = Math.max(1, Math.round(display.bounds.height));
    let regionPt: Rect | undefined;

    if (opts.region) {
      const r = opts.region;
      if (
        !Number.isFinite(r.x) ||
        !Number.isFinite(r.y) ||
        !Number.isFinite(r.width) ||
        !Number.isFinite(r.height) ||
        r.width <= 0 ||
        r.height <= 0
      ) {
        throw new PerceptionError(
          "INVALID_INSPECT_RECT",
          "observeScreen region width and height must be positive finite numbers",
        );
      }
      let frameRegion: Rect;
      if (opts.coordSpace === "norm1000") {
        frameRegion = norm1000RectToFrame(r, display.width, display.height);
      } else if (opts.coordSpace === "display") {
        frameRegion = { x: r.x * pxPerPtX, y: r.y * pxPerPtY, width: r.width * pxPerPtX, height: r.height * pxPerPtY };
      } else if (opts.coordSpace === "global") {
        frameRegion = {
          x: (r.x - display.bounds.x) * pxPerPtX,
          y: (r.y - display.bounds.y) * pxPerPtY,
          width: r.width * pxPerPtX,
          height: r.height * pxPerPtY,
        };
      } else {
        frameRegion = { ...r };
      }

      const x0 = Math.max(0, Math.floor(frameRegion.x));
      const y0 = Math.max(0, Math.floor(frameRegion.y));
      const x1 = Math.min(display.width, Math.ceil(frameRegion.x + frameRegion.width));
      const y1 = Math.min(display.height, Math.ceil(frameRegion.y + frameRegion.height));
      const cw = x1 - x0;
      const ch = y1 - y0;
      if (cw <= 0 || ch <= 0) {
        throw new PerceptionError("INVALID_INSPECT_RECT", "observeScreen region lies outside the frame bounds");
      }
      regionPt = { x: x0 * ptPerPxX, y: y0 * ptPerPxY, width: cw * ptPerPxX, height: ch * ptPerPxY };
      capX = Math.round(display.bounds.x + regionPt.x);
      capY = Math.round(display.bounds.y + regionPt.y);
      capW = Math.max(1, Math.round(regionPt.width));
      capH = Math.max(1, Math.round(regionPt.height));
    }

    const format = opts.format ?? "png";
    const includeImage = opts.includeImage !== false;
    if (!includeImage) {
      const outW = regionPt ? Math.max(1, Math.round(regionPt.width * pxPerPtX)) : display.width;
      const outH = regionPt ? Math.max(1, Math.round(regionPt.height * pxPerPtY)) : display.height;
      return {
        buffer: Buffer.alloc(0),
        mimeType: "image/png",
        width: outW,
        height: outH,
        display: { ...display, bounds: { ...display.bounds } },
        displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
        scale: display.scaleFactor,
        capturedAt: this.nowMsFn(),
        seq: ++this.frameSeq,
        ...(regionPt !== undefined ? { regionPt } : {}),
      };
    }

    const res = await this.callWorker<{
      width: number;
      height: number;
      bufferBase64: string;
      mimeType: ScreenObservation["mimeType"];
    }>("observe_screen", {
      x: capX,
      y: capY,
      width: capW,
      height: capH,
      format,
      quality: opts.quality ?? 80,
      maxWidth: opts.maxWidth,
      cursor: opts.cursor !== false,
    });

    const rawBytes = Buffer.from(res.bufferBase64, "base64");
    if (format === "raw") {
      let rgba = res.mimeType === "image/png" ? decodePng(rawBytes) : { width: res.width, height: res.height, data: new Uint8Array(rawBytes) };
      if (opts.maxWidth && opts.maxWidth > 0 && rgba.width > opts.maxWidth) {
        const th = Math.max(1, Math.round(rgba.height * (opts.maxWidth / rgba.width)));
        rgba = scaleRgba(rgba, opts.maxWidth, th, "bilinear");
      }
      return {
        buffer: Buffer.from(rgba.data),
        mimeType: "application/octet-stream",
        width: rgba.width,
        height: rgba.height,
        display: { ...display, bounds: { ...display.bounds } },
        displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
        scale: display.scaleFactor,
        capturedAt: this.nowMsFn(),
        seq: ++this.frameSeq,
        rawRgba: rgba.data,
        rawWidth: rgba.width,
        rawHeight: rgba.height,
        ...(regionPt !== undefined ? { regionPt } : {}),
      };
    }

    let outBuf: Buffer = rawBytes;
    let outW = res.width;
    let outH = res.height;
    let rawRgba: Uint8Array | undefined;
    if (res.mimeType === "image/png" || format === "png") {
      let rgba = decodePng(rawBytes);
      if (opts.maxWidth && opts.maxWidth > 0 && rgba.width > opts.maxWidth) {
        const th = Math.max(1, Math.round(rgba.height * (opts.maxWidth / rgba.width)));
        rgba = scaleRgba(rgba, opts.maxWidth, th, "bilinear");
        outBuf = encodePng(rgba, { colorType: "auto", filter: "sub", compressionLevel: 1 });
      }
      outW = rgba.width;
      outH = rgba.height;
      rawRgba = rgba.data;
    }

    return {
      buffer: outBuf,
      mimeType: format === "jpeg" && res.mimeType === "image/jpeg" ? "image/jpeg" : "image/png",
      width: outW,
      height: outH,
      display: { ...display, bounds: { ...display.bounds } },
      displays: displays.map((d) => ({ ...d, bounds: { ...d.bounds } })),
      scale: display.scaleFactor,
      capturedAt: this.nowMsFn(),
      seq: ++this.frameSeq,
      ...(rawRgba ? { rawRgba, rawWidth: outW, rawHeight: outH } : {}),
      ...(regionPt !== undefined ? { regionPt } : {}),
    };
  }

  async listWindows(): Promise<WindowInfo[]> {
    const res = await this.callWorker<{ windows: WindowInfo[] }>("list_windows");
    return res.windows ?? [];
  }

  async queryAccessibility(opts: AxQueryOptions): Promise<AxSnapshot> {
    const windows = await this.listWindows();
    let win: WindowInfo | undefined;
    if (opts.windowId) win = windows.find((w) => w.id.toLowerCase() === opts.windowId!.toLowerCase());
    else if (opts.pid !== undefined) win = windows.find((w) => w.pid === opts.pid && w.visible);
    else win = windows.find((w) => w.focused && w.visible) ?? windows.find((w) => w.visible);

    const tableId = `ax-${this.tableEpoch}-${win?.id ?? "desktop"}`;
    const includeStatic = opts.includeStatic ?? !opts.actionableOnly;
    const filterKey = JSON.stringify({
      role: opts.role?.trim().toLowerCase() ?? null,
      name: opts.name?.trim().toLowerCase() ?? null,
      actionableOnly: Boolean(opts.actionableOnly),
      includeStatic,
      maxElements: opts.maxElements ?? null,
      clipToFrame: opts.clipToFrame ?? null,
    });
    const lastEntry = this.lastAxHashByTable.get(tableId);
    const prevHash =
      opts.prevHash !== undefined ? opts.prevHash : lastEntry?.filterKey === filterKey ? lastEntry.hash : undefined;

    const workerAx = await this.callWorker<{
      app?: string;
      pid?: number;
      windowTitle?: string;
      elements?: AxElement[];
    }>("query_ax", {
      windowId: win?.id ?? opts.windowId,
      pid: win?.pid ?? opts.pid,
      tableId,
    });

    const resolvedPid = win?.pid || workerAx.pid || 0;
    const startTime =
      win?.startTime ?? (resolvedPid > 0 ? (await this.inspectProcess(resolvedPid))?.startTime ?? 0 : 0);
    const rawElements = workerAx.elements ?? [];

    const hasElementFilter = Boolean(opts.role || opts.name || opts.actionableOnly);
    let elementsForSnapshot: AxElement[];
    let suppressedFromFull = 0;
    if (hasElementFilter) {
      const { safe, suppressedCount } = filterSecureAxTree(rawElements);
      suppressedFromFull = suppressedCount;
      const roleLow = opts.role?.trim().toLowerCase();
      const roleNorm = opts.role ? normalizeAxRole(opts.role) : null;
      const nameLow = opts.name?.trim().toLowerCase();
      elementsForSnapshot = safe.filter((el) => {
        if (opts.actionableOnly && !isAxElementActionable(el)) return false;
        if (roleLow && el.role.toLowerCase() !== roleLow && normalizeAxRole(el.role) !== roleNorm) return false;
        if (nameLow && !el.name.toLowerCase().includes(nameLow)) return false;
        return true;
      });
    } else {
      elementsForSnapshot = rawElements;
    }

    const snapshot = buildAxSnapshot({
      app: win?.appName || workerAx.app || "Desktop",
      pid: resolvedPid,
      startTime,
      windowId: win?.id ?? opts.windowId,
      windowTitle: win?.title ?? workerAx.windowTitle,
      tableId,
      seq: ++this.axSeq,
      elements: elementsForSnapshot,
      windows,
      maxElements: opts.maxElements,
      prevHash,
      prevTableId: opts.prevTableId,
      includeStatic,
      clipToFrame: opts.clipToFrame,
    });

    if (hasElementFilter && suppressedFromFull > 0) {
      snapshot.suppressedSensitiveCount = suppressedFromFull;
      snapshot.textTable = formatAxTable(snapshot);
    }

    if (win) this.lastAxSnapshotByWindow.set(win.id, snapshot);
    this.lastAxSnapshotByWindow.set(tableId, snapshot);
    this.lastAxHashByTable.set(tableId, { filterKey, hash: snapshot.hash });
    return snapshot;
  }

  private async resolveActionGlobalPoint(
    x: number,
    y: number,
    coordSpace?: CoordSpace,
    displayId?: string,
  ): Promise<Point> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PerceptionError("INVALID_COORDINATE", `Invalid coordinate (${x}, ${y})`);
    }
    const space: CoordSpace = coordSpace ?? (displayId ? "frame" : "global");
    if (space === "global") return { x, y };
    const display = await this.resolveDisplay(displayId);
    if (space === "display") return { x: display.bounds.x + x, y: display.bounds.y + y };
    if (space === "norm1000") {
      const fp = norm1000ToFrame(x, y, display.width, display.height);
      return frameToGlobal(fp.x, fp.y, display.width, display.height, display);
    }
    return frameToGlobal(x, y, display.width, display.height, display);
  }

  private async verifyTargetBind(
    bind?: ProcessBind,
  ): Promise<{ ok: true } | { ok: false; errorCode: string; error: string }> {
    if (!bind) return { ok: true };
    const proc = await this.inspectProcess(bind.pid);
    if (!proc || proc.startTime === undefined || proc.startTime !== bind.startTime) {
      return {
        ok: false,
        errorCode: "stale_target",
        error: `Bound process pid=${bind.pid} startTime=${bind.startTime} is no longer active`,
      };
    }
    if (bind.windowId) {
      const wins = await this.listWindows();
      const win = wins.find((w) => w.id.toLowerCase() === bind.windowId!.toLowerCase() && w.visible && !w.minimized);
      if (!win || win.pid !== bind.pid || (win.startTime !== undefined && win.startTime !== bind.startTime)) {
        return {
          ok: false,
          errorCode: "off_target_window",
          error: `Bound window ${bind.windowId} is missing or mismatched`,
        };
      }
    }
    return { ok: true };
  }

  private toWindowSummary(win?: WindowInfo): WindowSummary | undefined {
    if (!win) return undefined;
    return {
      id: win.id,
      title: win.title,
      appName: win.appName,
      pid: win.pid,
      ...(win.startTime !== undefined ? { startTime: win.startTime } : {}),
      bounds: { ...win.bounds },
    };
  }

  async executeGuiAction(
    action: GuiAction,
    opts?: { targetBind?: ProcessBind; axOnly?: boolean; signal?: AbortSignal },
  ): Promise<BackendActionResult> {
    if (opts?.signal?.aborted) {
      return { ok: false, action: action.kind, errorCode: "aborted", error: "Action aborted" };
    }
    const bindCheck = await this.verifyTargetBind(opts?.targetBind);
    if (!bindCheck.ok) {
      return { ok: false, action: action.kind, errorCode: bindCheck.errorCode, error: bindCheck.error };
    }

    if (action.kind === "ax_press" || action.kind === "ax_type" || action.kind === "ax_focus") {
      const wins = await this.listWindows();
      const focusedWin = wins.find((w) => w.focused && w.visible) ?? wins.find((w) => w.visible);
      let snapshot: AxSnapshot | undefined = action.tableId
        ? this.lastAxSnapshotByWindow.get(action.tableId)
        : focusedWin
          ? this.lastAxSnapshotByWindow.get(focusedWin.id)
          : undefined;
      if (!snapshot) snapshot = await this.queryAccessibility({ windowId: focusedWin?.id });
      if (action.tableId && action.tableId !== snapshot.tableId) {
        return { ok: false, action: action.kind, tier: "ax", errorCode: "stale_target", error: "AX tableId mismatch" };
      }

      const axEl = snapshot.elements.find((e) => e.ref === action.ref);
      if (!axEl) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "stale_target",
          error: `Element #${action.ref} not found or suppressed`,
        };
      }
      if (isPasswordOrSecureElement(axEl)) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "secure_element_blocked",
          error: "Secure element interaction blocked",
        };
      }
      if (!axEl.enabled) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "element_disabled",
          error: `Element #${action.ref} is disabled`,
        };
      }
      if (opts?.axOnly && !axEl.actionable) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: "ax_focus_failed",
          error: `Element #${action.ref} is not actionable in axOnly mode`,
        };
      }

      const res = await this.callWorker<{ ok: boolean; errorCode?: string; error?: string }>(
        "ax_action",
        {
          kind: action.kind,
          tableId: snapshot.tableId,
          nodeId: axEl.nodeId,
          ref: action.ref,
          axOnly: Boolean(opts?.axOnly),
          ...(action.kind === "ax_type"
            ? { text: action.text, clearFirst: Boolean(action.clearFirst), submit: Boolean(action.submit) }
            : {}),
        },
        { signal: opts?.signal },
      );
      if (!res.ok) {
        return {
          ok: false,
          action: action.kind,
          tier: "ax",
          errorCode: res.errorCode ?? "ax_focus_failed",
          error: res.error ?? "UIA action failed",
        };
      }
      const elSummary: AxElementSummary = {
        ref: axEl.ref,
        role: axEl.role,
        name: axEl.name,
        bounds: { ...axEl.bounds },
      };
      return {
        ok: true,
        action: action.kind,
        tier: "ax",
        activeWindow: this.toWindowSummary(focusedWin),
        focusedElement: elSummary,
        changedRect: { ...axEl.bounds },
        ...(snapshot.pid > 0
          ? {
              targetBound: {
                pid: snapshot.pid,
                startTime: snapshot.startTime,
                ...(snapshot.windowId ? { windowId: snapshot.windowId } : {}),
                appName: snapshot.app,
              },
            }
          : {}),
      };
    }

    if (action.kind === "release_all") {
      await this.releaseAll();
      return { ok: true, action: "release_all", tier: "hid" };
    }

    if (action.kind === "move") {
      const pt = await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId);
      const res = await this.callWorker<{ ok: boolean; warning?: string }>("hid_move", { x: pt.x, y: pt.y }, { signal: opts?.signal });
      return { ok: Boolean(res.ok), action: "move", tier: "hid", ...(res.warning ? { warning: res.warning } : {}) };
    }

    if (action.kind === "click" || action.kind === "double_click") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const res = await this.callWorker<{ ok: boolean; warning?: string }>(
        "hid_click",
        {
          ...(pt ? { x: pt.x, y: pt.y } : {}),
          button: action.button ?? "left",
          count: action.kind === "double_click" ? 2 : (action.count ?? 1),
          modifiers: action.kind === "click" ? (action.modifiers ?? []) : [],
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: action.kind, tier: "hid", ...(res.warning ? { warning: res.warning } : {}) };
    }

    if (action.kind === "hold_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      const res = await this.callWorker<{ ok: boolean }>("hid_hold_mouse", { ...(pt ? { x: pt.x, y: pt.y } : {}), button }, { signal: opts?.signal });
      if (res.ok) {
        this.heldButtons.add(button);
        if (!this.dragOrigin && pt) this.dragOrigin = { ...pt };
      }
      return { ok: Boolean(res.ok), action: "hold_mouse", tier: "hid" };
    }

    if (action.kind === "release_mouse") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const button: MouseButton = action.button ?? "left";
      const res = await this.callWorker<{ ok: boolean }>("hid_release_mouse", { ...(pt ? { x: pt.x, y: pt.y } : {}), button }, { signal: opts?.signal });
      this.heldButtons.delete(button);
      if (this.heldButtons.size === 0) this.dragOrigin = null;
      return { ok: Boolean(res.ok), action: "release_mouse", tier: "hid" };
    }

    if (action.kind === "drag") {
      const fromPt = await this.resolveActionGlobalPoint(action.fromX, action.fromY, action.coordSpace, action.displayId);
      const toPt = await this.resolveActionGlobalPoint(action.toX, action.toY, action.coordSpace, action.displayId);
      const button: MouseButton = action.button ?? "left";
      const steps = Math.max(2, Math.min(60, Math.round(action.steps ?? 10)));
      const durationMs = Math.max(0, action.durationMs ?? 120);
      const stepDelayMs = durationMs > 0 ? durationMs / steps : 0;

      const abortableSleep = async (ms: number): Promise<boolean> => {
        if (ms <= 0) return !opts?.signal?.aborted;
        if (opts?.signal?.aborted) return false;
        return await new Promise<boolean>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
          };
          const timer = setTimeout(() => {
            opts?.signal?.removeEventListener("abort", onAbort);
            resolve(true);
          }, ms);
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      };

      const abortedResult = (): BackendActionResult => ({
        ok: false,
        action: "drag",
        tier: "hid",
        errorCode: "aborted",
        error: "Action aborted",
      });

      try {
        if (opts?.signal?.aborted) return abortedResult();
        const moveStart = await this.callWorker<{ ok: boolean }>("hid_move", { x: fromPt.x, y: fromPt.y }, { signal: opts?.signal });
        if (!moveStart.ok) return { ok: false, action: "drag", tier: "hid" };
        if (opts?.signal?.aborted) return abortedResult();

        this.heldButtons.add(button);
        this.dragOrigin = { ...fromPt };
        const holdRes = await this.callWorker<{ ok: boolean }>(
          "hid_hold_mouse",
          { x: fromPt.x, y: fromPt.y, button },
          { signal: opts?.signal },
        );
        if (!holdRes.ok) {
          this.heldButtons.delete(button);
          if (this.heldButtons.size === 0) this.dragOrigin = null;
          return { ok: false, action: "drag", tier: "hid" };
        }

        for (let i = 1; i <= steps; i += 1) {
          if (opts?.signal?.aborted) return abortedResult();
          const t = i / steps;
          const cx = fromPt.x + (toPt.x - fromPt.x) * t;
          const cy = fromPt.y + (toPt.y - fromPt.y) * t;
          const stepRes = await this.callWorker<{ ok: boolean }>("hid_move", { x: cx, y: cy }, { signal: opts?.signal });
          if (!stepRes.ok) return { ok: false, action: "drag", tier: "hid" };
          if (!(await abortableSleep(stepDelayMs))) return abortedResult();
        }

        if (opts?.signal?.aborted) return abortedResult();
        const relRes = await this.callWorker<{ ok: boolean }>(
          "hid_release_mouse",
          { x: toPt.x, y: toPt.y, button },
          { signal: opts?.signal },
        );
        if (!relRes.ok) return { ok: false, action: "drag", tier: "hid" };
        this.heldButtons.delete(button);
        if (this.heldButtons.size === 0) this.dragOrigin = null;

        return {
          ok: true,
          action: "drag",
          tier: "hid",
          changedRect: {
            x: Math.min(fromPt.x, toPt.x),
            y: Math.min(fromPt.y, toPt.y),
            width: Math.max(1, Math.abs(toPt.x - fromPt.x)),
            height: Math.max(1, Math.abs(toPt.y - fromPt.y)),
          },
        };
      } catch (err) {
        if (opts?.signal?.aborted || (err instanceof Error && err.message === "aborted")) {
          return abortedResult();
        }
        throw err;
      }
    }

    if (action.kind === "scroll") {
      const pt =
        action.x !== undefined && action.y !== undefined
          ? await this.resolveActionGlobalPoint(action.x, action.y, action.coordSpace, action.displayId)
          : undefined;
      const res = await this.callWorker<{ ok: boolean }>(
        "hid_scroll",
        { ...(pt ? { x: pt.x, y: pt.y } : {}), dx: action.dx ?? 0, dy: action.dy ?? 0, clicks: action.clicks ?? 1 },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "scroll", tier: "hid" };
    }

    if (action.kind === "type_text") {
      const res = await this.callWorker<{ ok: boolean }>(
        "hid_type_text",
        {
          text: action.text,
          pasteFastPath: Boolean(action.pasteFastPath),
          clearFirst: Boolean(action.clearFirst),
          submit: Boolean(action.submit),
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "type_text", tier: "hid" };
    }

    if (action.kind === "press_key") {
      const vk = resolveWindowsVirtualKey(action.key);
      const res = await this.callWorker<{ ok: boolean }>(
        "hid_press_key",
        {
          key: action.key,
          ...(vk ? { vk: vk.vk, ext: vk.ext } : {}),
          modifiers: action.modifiers ?? [],
          repeat: action.repeat ?? 1,
        },
        { signal: opts?.signal },
      );
      return { ok: Boolean(res.ok), action: "press_key", tier: "hid" };
    }

    if (action.kind === "hold_key") {
      const vk = resolveWindowsVirtualKey(action.key);
      if (!vk) {
        return { ok: false, action: "hold_key", tier: "hid", errorCode: "unsupported_action", error: `Unknown key: ${action.key}` };
      }
      const res = await this.callWorker<{ ok: boolean }>(
        "hid_hold_key",
        { key: action.key, vk: vk.vk, ext: vk.ext },
        { signal: opts?.signal },
      );
      if (res.ok && !this.heldKeys.includes(action.key)) this.heldKeys.push(action.key);
      return { ok: Boolean(res.ok), action: "hold_key", tier: "hid" };
    }

    if (action.kind === "release_key") {
      const vk = resolveWindowsVirtualKey(action.key);
      if (!vk) {
        return { ok: false, action: "release_key", tier: "hid", errorCode: "unsupported_action", error: `Unknown key: ${action.key}` };
      }
      const res = await this.callWorker<{ ok: boolean }>(
        "hid_release_key",
        { key: action.key, vk: vk.vk, ext: vk.ext },
        { signal: opts?.signal },
      );
      const idx = this.heldKeys.lastIndexOf(action.key);
      if (idx >= 0) this.heldKeys.splice(idx, 1);
      return { ok: Boolean(res.ok), action: "release_key", tier: "hid" };
    }

    return { ok: false, action: "unknown", errorCode: "unsupported_action", error: "Unsupported GUI action" };
  }

  async releaseAll(opts?: { dragOrigin?: Point }): Promise<void> {
    const origin = opts?.dragOrigin ?? (this.heldButtons.size > 0 ? this.dragOrigin : null);
    const buttons = [...this.heldButtons];
    const keys = [...this.heldKeys].map((k) => {
      const resolved = resolveWindowsVirtualKey(k);
      return resolved ? { key: k, vk: resolved.vk, ext: resolved.ext } : k;
    });
    this.heldButtons.clear();
    this.dragOrigin = null;
    this.heldKeys.length = 0;

    await this.callWorker("hid_release_all", {
      ...(origin ? { dragOrigin: origin } : {}),
      ...(buttons.length > 0 ? { buttons } : {}),
      ...(keys.length > 0 ? { keys } : {}),
    });
  }

  async manageWindow(cmd: WindowCommand): Promise<WindowInfo | { ok: boolean }> {
    if (cmd.op === "focus") {
      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "focus",
        ...(cmd.windowId !== undefined ? { windowId: cmd.windowId } : {}),
        ...(cmd.title !== undefined ? { title: cmd.title } : {}),
        ...(cmd.pid !== undefined ? { pid: cmd.pid } : {}),
        ...(cmd.appName !== undefined ? { appName: cmd.appName } : {}),
      });
    }

    if (cmd.op === "move_resize") {
      const space: CoordSpace = cmd.coordSpace ?? "global";
      if (cmd.x !== undefined && !Number.isFinite(cmd.x)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} x: ${cmd.x}`);
      }
      if (cmd.y !== undefined && !Number.isFinite(cmd.y)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} y: ${cmd.y}`);
      }
      if (cmd.width !== undefined && (!Number.isFinite(cmd.width) || cmd.width <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} width: ${cmd.width}`);
      }
      if (cmd.height !== undefined && (!Number.isFinite(cmd.height) || cmd.height <= 0)) {
        throw new PerceptionError("INVALID_COORDINATE", `Invalid ${space} height: ${cmd.height}`);
      }

      const wins = await this.listWindows();
      const win = wins.find((w) => w.id.toLowerCase() === cmd.windowId.toLowerCase());
      if (!win) return { ok: false };
      const display = await this.resolveDisplay(win.displayId);
      const ptPerPxX = display.bounds.width / Math.max(1, display.width);
      const ptPerPxY = display.bounds.height / Math.max(1, display.height);

      let newX = win.bounds.x;
      let newY = win.bounds.y;
      let newW = win.bounds.width;
      let newH = win.bounds.height;

      if (space === "norm1000") {
        if (cmd.x !== undefined) newX = display.bounds.x + norm1000ToAxis(cmd.x, display.width) * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + norm1000ToAxis(cmd.y, display.height) * ptPerPxY;
        if (cmd.width !== undefined) newW = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.width)) / 1000) * display.bounds.width));
        if (cmd.height !== undefined) newH = Math.max(1, Math.round((Math.max(0, Math.min(1000, cmd.height)) / 1000) * display.bounds.height));
      } else if (space === "frame") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x * ptPerPxX;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y * ptPerPxY;
        if (cmd.width !== undefined) newW = Math.max(1, cmd.width * ptPerPxX);
        if (cmd.height !== undefined) newH = Math.max(1, cmd.height * ptPerPxY);
      } else if (space === "display") {
        if (cmd.x !== undefined) newX = display.bounds.x + cmd.x;
        if (cmd.y !== undefined) newY = display.bounds.y + cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      } else {
        if (cmd.x !== undefined) newX = cmd.x;
        if (cmd.y !== undefined) newY = cmd.y;
        if (cmd.width !== undefined) newW = cmd.width;
        if (cmd.height !== undefined) newH = cmd.height;
      }

      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "move_resize",
        windowId: win.id,
        x: newX,
        y: newY,
        width: newW,
        height: newH,
      });
    }

    if (cmd.op === "state") {
      return await this.callWorker<WindowInfo | { ok: boolean }>("manage_window", {
        op: "state",
        windowId: cmd.windowId,
        state: cmd.state,
      });
    }

    return { ok: false };
  }

  async openTarget(
    target: string,
    opts?: { kind?: "app" | "url" | "auto"; args?: string[] },
  ): Promise<{ ok: boolean; pid?: number; title?: string; error?: string }> {
    const trimmed = target.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(target)) {
      return { ok: false, error: "invalid_target" };
    }
    for (const a of opts?.args ?? []) {
      if (/[\x00-\x1f\x7f]/.test(a)) {
        return { ok: false, error: "invalid_target" };
      }
    }
    const isWinDrivePath = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isUncPath = /^\\\\/.test(trimmed);
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    const scheme = schemeMatch?.[1]?.toLowerCase() ?? "";
    const isUrl = opts?.kind === "url" || (!isWinDrivePath && !isUncPath && schemeMatch !== null);
    if (isUrl) {
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return { ok: false, error: "unsafe_url_scheme" };
      }
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: "invalid_target" };
      }
      if (parsed.protocol === "mailto:" && (/["'`\s]/.test(trimmed) || parsed.pathname.trim().length === 0)) {
        return { ok: false, error: "invalid_target" };
      }
    }
    try {
      return await this.callWorker<{ ok: boolean; pid?: number; title?: string; error?: string }>("open_target", {
        target: trimmed,
        args: isUrl ? [] : (opts?.args ?? []),
      });
    } catch {
      return { ok: false, error: "open_not_found" };
    }
  }

  async clipboardRead(kind: "text" | "image" | "auto" = "auto"): Promise<ClipboardContent> {
    const res = await this.callWorker<ClipboardContent>("clipboard_read", { kind });
    if (res.kind === "text" && typeof res.text === "string") {
      const { text, redacted } = redactSecrets(res.text);
      return {
        kind: "text",
        text,
        ...(redacted.length > 0 ? { redacted } : {}),
      };
    }
    if (res.kind === "image" && typeof res.imageBase64 === "string") {
      const decoded = decodePng(Buffer.from(res.imageBase64, "base64"));
      return {
        kind: "image",
        imageBase64: res.imageBase64,
        mimeType: "image/png",
        width: decoded.width,
        height: decoded.height,
      };
    }
    return { kind: "empty" };
  }

  async clipboardWrite(content: ClipboardWriteInput): Promise<{ ok: boolean }> {
    if (content.kind === "image") {
      decodePng(Buffer.from(content.imageBase64, "base64"));
    }
    const res = await this.callWorker<{ ok: boolean }>("clipboard_write", content as unknown as Record<string, unknown>);
    return { ok: Boolean(res.ok) };
  }

  async listProcesses(filter?: ProcessFilter): Promise<ProcessInfo[]> {
    const res = await this.callWorker<{ processes: ProcessInfo[] }>("list_processes");
    let list = res.processes ?? [];
    if (filter?.pid !== undefined) list = list.filter((p) => p.pid === filter.pid);
    if (filter?.query) {
      const q = filter.query.toLowerCase();
      list = list.filter((p) => p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q));
    }
    if (filter?.user) list = list.filter((p) => p.user === filter.user);
    if (filter?.sortBy === "cpu") list.sort((a, b) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0));
    else if (filter?.sortBy === "memory") list.sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0));
    else list.sort((a, b) => a.pid - b.pid);
    if (filter?.limit !== undefined && filter.limit > 0) list = list.slice(0, filter.limit);
    return list;
  }

  async inspectProcess(pid: number): Promise<ProcessInfo | null> {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const list = await this.listProcesses({ pid });
    return list[0] ?? null;
  }

  async signalProcess(pid: number, signal: string): Promise<{ ok: boolean; error?: string }> {
    if (!Number.isInteger(pid) || pid <= 4 || pid === process.pid) {
      return { ok: false, error: "protected_pid" };
    }
    try {
      return await this.callWorker<{ ok: boolean; error?: string }>("signal_process", {
        pid,
        signal: signal.trim().toUpperCase(),
      });
    } catch {
      return { ok: false, error: "process_not_found" };
    }
  }

  async getSystemInfo(): Promise<SystemInfo> {
    let gpus: GpuInfo[] | undefined;
    try {
      const res = await this.execCommandFn(
        "nvidia-smi",
        ["--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
        { timeoutMs: 2500, env: buildScrubbedEnv(this.opts.env) },
      );
      if (res.exitCode === 0) {
        const text = typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8");
        const parsed: GpuInfo[] = [];
        for (const line of text.split(/\r?\n/)) {
          const cols = line.split(",").map((s) => s.trim());
          if (cols.length >= 6) {
            parsed.push({
              index: Number(cols[0]),
              name: cols[1]!,
              memoryUsedMiB: Number(cols[2]),
              memoryTotalMiB: Number(cols[3]),
              utilizationPct: Number(cols[4]),
              temperatureC: Number(cols[5]),
            });
          }
        }
        if (parsed.length > 0) gpus = parsed;
      }
    } catch {
      /* ignore */
    }
    const cpus = os.cpus();
    return {
      hostname: os.hostname(),
      platform: "win32",
      release: os.release(),
      arch: process.arch,
      uptimeSec: Math.floor(os.uptime()),
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model ?? "unknown",
      loadAvg: [0, 0, 0],
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      display: null,
      waylandDisplay: null,
      ...(gpus ? { gpus } : {}),
    };
  }

  async getEnvInfo(filter?: string): Promise<EnvInfo> {
    const scrubbed = buildScrubbedEnv(this.opts.env);
    const variables: Record<string, string> = {};
    const f = filter?.toLowerCase();
    for (const [k, v] of Object.entries(scrubbed)) {
      if (v === undefined) continue;
      if (f && !k.toLowerCase().includes(f)) continue;
      variables[k] = redactSecrets(v).text;
    }
    return {
      platform: "win32",
      shell: scrubbed.COMSPEC || "powershell.exe",
      cwd: process.cwd(),
      homeDir: os.homedir(),
      tempDir: os.tmpdir(),
      nodeVersion: process.version,
      display: null,
      waylandDisplay: null,
      sessionType: "win32",
      desktop: "Windows",
      variables,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const w = this.worker;
    if (!w || w.exitCode !== null) {
      this.worker = null;
      this.cleanupWorkerScriptDir();
      return;
    }
    try {
      if (w.stdin) {
        w.stdin.write(`${JSON.stringify({ id: this.nextReqId++, op: "shutdown", params: {} })}\n`);
        w.stdin.end();
      }
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      const t1 = setTimeout(() => {
        try {
          w.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, 250);
      const t2 = setTimeout(() => {
        try {
          w.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finish();
      }, 750);
      w.once("exit", () => {
        clearTimeout(t1);
        clearTimeout(t2);
        finish();
      });
    });
    this.worker = null;
    this.cleanupWorkerScriptDir();
  }
}
