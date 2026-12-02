<#
  DeepSeek Harness boot launcher (Windows).

  Starts the desktop app at user logon, then closes its main window so the app
  keeps running with only the system tray icon. The main window's own close
  handler hides it to the tray, so this is the same thing the window's X button
  does - never a quit.

  The file is deliberately pure ASCII: Windows PowerShell 5.1 reads UTF-8 files
  without a BOM as ANSI and would break on non-ASCII literals. All user-facing
  wording is composed by the host plugin from the returned `code`.

  Emits exactly one JSON line on stdout. Diagnostics go to -LogPath when given.

  Modes:
    (default)      start the app, wait for its main window, close that window
    -Probe         do not start anything; report which window would be closed
    -HideExisting  do not start anything; close the running app's main window
#>
param(
  [string]$ExePath = '',
  [switch]$Probe,
  [switch]$HideExisting,
  [int]$TimeoutSeconds = 180,
  [string]$LogPath = ''
)

$ErrorActionPreference = 'Stop'

# At logon nobody sees stdout, so the log is the only diagnostic channel: default
# it to the same file the host plugin writes.
if ([string]::IsNullOrWhiteSpace($LogPath)) {
  $LogPath = Join-Path $env:USERPROFILE '.dsh\log\dsh-config-autostart.log'
}

$nativeSource = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class DshTrayWindow {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr hwnd, int index);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern IntPtr GetWindowLong32(IntPtr hwnd, int index);
  [DllImport("user32.dll")] private static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);

  public const int GWL_STYLE = -16;
  public const uint WM_CLOSE = 0x0010;

  private static long StyleOf(IntPtr hwnd) {
    IntPtr value = IntPtr.Size == 8 ? GetWindowLongPtr64(hwnd, GWL_STYLE) : GetWindowLong32(hwnd, GWL_STYLE);
    return value.ToInt64();
  }

  /// One row per top-level window of the process: handle|pid|class|title|visible|style
  public static List<string> Snapshot(uint pid) {
    List<string> rows = new List<string>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (pid != 0 && owner != pid) return true;
      StringBuilder cls = new StringBuilder(256);
      GetClassNameW(hwnd, cls, cls.Capacity);
      StringBuilder title = new StringBuilder(1024);
      GetWindowTextW(hwnd, title, title.Capacity);
      rows.Add(string.Join("|", new string[] {
        hwnd.ToInt64().ToString(),
        owner.ToString(),
        cls.ToString(),
        title.ToString().Replace("|", "/"),
        IsWindowVisible(hwnd) ? "1" : "0",
        StyleOf(hwnd).ToString()
      }));
      return true;
    }, IntPtr.Zero);
    return rows;
  }

  public static bool Close(IntPtr hwnd) {
    if (!IsWindow(hwnd)) return false;
    return PostMessageW(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
  }
}
"@

Add-Type -TypeDefinition $nativeSource -Language CSharp | Out-Null

function Write-RunLog {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($LogPath)) { return }
  try {
    $parent = Split-Path -Parent $LogPath
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $stamp = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
    Add-Content -LiteralPath $LogPath -Value ($stamp + ' ' + $Text) -Encoding UTF8
  } catch { }
}

function Get-WindowRows {
  param([int]$ProcessId)
  $rows = @()
  foreach ($raw in [DshTrayWindow]::Snapshot([uint32]$ProcessId)) {
    $parts = $raw.Split('|')
    if ($parts.Length -lt 6) { continue }
    $rows += [pscustomobject]@{
      Handle  = [int64]$parts[0]
      Pid     = [int]$parts[1]
      Class   = $parts[2]
      Title   = $parts[3]
      Visible = ($parts[4] -eq '1')
      Style   = [int64]$parts[5]
    }
  }
  return $rows
}

# The desktop main window is the only top-level Chrome_WidgetWin_1 of the app
# that is resizable and maximizable. The welcome/login window is neither, and
# closing that one quits the app, so it must never match here.
function Test-MainWindow {
  param($Row)
  if ($Row.Class -ne 'Chrome_WidgetWin_1') { return $false }
  if (-not $Row.Visible) { return $false }
  $maximizeBox = ($Row.Style -band 0x00010000) -ne 0
  $thickFrame = ($Row.Style -band 0x00040000) -ne 0
  return ($maximizeBox -and $thickFrame)
}

function Get-AppProcesses {
  param([string]$Exe)
  $found = @()
  foreach ($candidate in @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) {
    try {
      if ($candidate.Path -eq $Exe) { $found += $candidate }
    } catch { }
  }
  return $found
}

function Find-MainWindowRows {
  param([object[]]$Processes)
  $matches = @()
  foreach ($process in $Processes) {
    foreach ($row in @(Get-WindowRows -ProcessId $process.Id)) {
      if (Test-MainWindow -Row $row) { $matches += $row }
    }
  }
  return $matches
}

function Send-Result {
  param($Result)
  # Write UTF-8 bytes straight to stdout. Console output encoding on this host is
  # not UTF-8, so a plain WriteLine would mojibake window titles.
  $json = $Result | ConvertTo-Json -Compress -Depth 6
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json + "`n")
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

$script:ExePath = $ExePath
if ([string]::IsNullOrWhiteSpace($script:ExePath)) {
  $script:ExePath = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
}

$result = [ordered]@{
  ok      = $false
  code    = 'unknown'
  message = ''
  mode    = ''
  exe     = $script:ExePath
  at      = (Get-Date).ToString('s')
}

if (-not (Test-Path -LiteralPath $script:ExePath)) {
  $result.code = 'exe-missing'
  $result.message = 'executable not found'
  Write-RunLog ('exe-missing ' + $script:ExePath)
  Send-Result $result
  exit 0
}

$running = @(Get-AppProcesses -Exe $script:ExePath)

if ($Probe) {
  $result.mode = 'probe'
  $result.running = $running.Count
  $rows = @(Find-MainWindowRows -Processes $running)
  $result.candidates = @($rows | ForEach-Object {
    [ordered]@{ handle = $_.Handle; pid = $_.Pid; title = $_.Title; style = ('0x' + $_.Style.ToString('X')) }
  })
  if ($running.Count -eq 0) {
    $result.ok = $true
    $result.code = 'not-running'
  } elseif ($rows.Count -eq 0) {
    $result.ok = $true
    $result.code = 'no-main-window'
  } else {
    $result.ok = $true
    $result.code = 'would-close'
  }
  $result.message = $result.code
  Write-RunLog ('probe code=' + $result.code + ' running=' + $result.running + ' candidates=' + $rows.Count)
  Send-Result $result
  exit 0
}

if ($HideExisting) {
  $result.mode = 'hide-existing'
  if ($running.Count -eq 0) {
    $result.code = 'not-running'
    $result.message = $result.code
    Write-RunLog 'hide-existing code=not-running'
    Send-Result $result
    exit 0
  }
  $rows = @(Find-MainWindowRows -Processes $running)
  if ($rows.Count -eq 0) {
    $result.ok = $true
    $result.code = 'already-hidden'
    $result.message = $result.code
    Write-RunLog 'hide-existing code=already-hidden'
    Send-Result $result
    exit 0
  }
  $closed = 0
  foreach ($row in $rows) {
    if ([DshTrayWindow]::Close([IntPtr]$row.Handle)) { $closed++ }
  }
  Start-Sleep -Milliseconds 700
  $stillVisible = @(Find-MainWindowRows -Processes @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue))
  $result.closed = $closed
  $result.stillVisible = $stillVisible.Count
  $result.ok = $closed -gt 0 -and $stillVisible.Count -eq 0
  if ($result.ok) { $result.code = 'hidden' } else { $result.code = 'close-failed' }
  $result.message = $result.code
  Write-RunLog ('hide-existing code=' + $result.code + ' closed=' + $closed + ' stillVisible=' + $stillVisible.Count)
  Send-Result $result
  exit 0
}

$result.mode = 'boot'
if ($running.Count -gt 0) {
  $result.ok = $true
  $result.code = 'already-running'
  $result.pids = @($running | ForEach-Object { $_.Id })
  $result.message = $result.code
  Write-RunLog ('boot code=already-running pids=' + ($result.pids -join ','))
  Send-Result $result
  exit 0
}

try {
  $started = Start-Process -FilePath $script:ExePath -PassThru
} catch {
  $result.code = 'start-failed'
  $result.message = $_.Exception.Message
  Write-RunLog ('boot code=start-failed ' + $_.Exception.Message)
  Send-Result $result
  exit 0
}

$result.pid = $started.Id
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$target = $null
$lastVisible = 0

while ((Get-Date) -lt $deadline) {
  if ($started.HasExited) { break }
  $rows = @(Get-WindowRows -ProcessId $started.Id)
  $lastVisible = @($rows | Where-Object { $_.Visible }).Count
  foreach ($row in $rows) {
    if (Test-MainWindow -Row $row) { $target = $row; break }
  }
  if ($null -ne $target) { break }
  Start-Sleep -Milliseconds 100
}

if ($started.HasExited) {
  $result.code = 'process-exited'
  $result.exitCode = $started.ExitCode
  $result.message = $result.code
  Write-RunLog ('boot code=process-exited exit=' + $started.ExitCode)
  Send-Result $result
  exit 0
}

if ($null -eq $target) {
  $result.code = 'window-timeout'
  $result.visibleWindows = $lastVisible
  $result.message = $result.code
  Write-RunLog ('boot code=window-timeout visible=' + $lastVisible)
  Send-Result $result
  exit 0
}

$result.handle = $target.Handle
$result.title = $target.Title
[void][DshTrayWindow]::Close([IntPtr]$target.Handle)
Start-Sleep -Milliseconds 700

$remaining = @(Find-MainWindowRows -Processes @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue))
$result.stillVisible = $remaining.Count
$result.ok = $remaining.Count -eq 0
if ($result.ok) { $result.code = 'hidden' } else { $result.code = 'close-failed' }
$result.message = $result.code
Write-RunLog ('boot code=' + $result.code + ' hwnd=' + $target.Handle + ' stillVisible=' + $remaining.Count)
Send-Result $result
exit 0
