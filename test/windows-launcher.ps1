$ErrorActionPreference = 'Stop'
Add-Type -Name BridgeTray -Namespace Test -MemberDefinition @'
    [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string name, string title);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
'@

$exe = Get-ChildItem -Path "$PSScriptRoot/../dist/DJ-Streaming-Bridge-*Windows-x64/DJ Streaming Bridge.exe" -ErrorAction Stop | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $exe) { throw 'Built DJ Streaming Bridge.exe not found under dist/' }
$exe = Resolve-Path $exe.FullName
$work = [IO.Directory]::CreateTempSubdirectory('bridge-launcher-').FullName
$start = [Diagnostics.ProcessStartInfo]::new($exe.Path)
$start.UseShellExecute = $false
$start.Environment['LOCALAPPDATA'] = $work
$start.Environment['BRIDGE_STATE_DIR'] = $work
[void][IO.Directory]::CreateDirectory("$work/shared")
$tray = [Test.BridgeTray]::GetShellWindow() -ne [IntPtr]::Zero
if ($tray) {
    # Keep the default browser from creating a profile in the isolated LOCALAPPDATA.
    Set-Content -LiteralPath "$work/no-open.cjs" -Value "if (process.argv[2] === 'panel') process.argv.push('--no-open');"
    $start.Environment['NODE_OPTIONS'] = '--require="' + $work.Replace('\', '/') + '/no-open.cjs"'
} else {
    # A service session has no notification area. Drive the same shutdown pipe.
    $start.Arguments = 'panel --no-open'
    $start.Environment['BRIDGE_APP_MODE'] = '1'
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
}
$app = [Diagnostics.Process]::Start($start)
try {
    if ($tray) {
        $log = "$work/.state/app.log"
        for ($i = 0; $i -lt 150 -and !$app.HasExited; $i++) {
            if ((Test-Path $log) -and (Select-String -Quiet -Path $log -SimpleMatch '控制面板 http://127.0.0.1:')) { break }
            Start-Sleep -Milliseconds 100
        }
        if ($i -eq 150 -or $app.HasExited) { throw 'Panel did not start under the tray launcher' }
        $window = [Test.BridgeTray]::FindWindow('DJMusicBridgeTrayWindowClass', 'DJ Streaming Bridge')
        [uint32]$owner = 0
        [void][Test.BridgeTray]::GetWindowThreadProcessId($window, [ref]$owner)
        if ($owner -ne $app.Id) { throw 'Missing tray window for the launched process' }
        # WM_COMMAND, menuQuitApp
        if (![Test.BridgeTray]::PostMessage($window, 0x111, 1004, 0)) { throw 'Tray Quit command failed' }
        Write-Host 'Sent Quit to the packaged tray window'
    } else {
        $line = $app.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(15)).GetAwaiter().GetResult()
        if ($line -notmatch 'http://127\.0\.0\.1:') { throw 'Panel did not start' }
        $app.StandardInput.WriteLine('shutdown')
        $app.StandardInput.Close()
        Write-Host 'No desktop shell. Sent shutdown and EOF through the packaged launcher'
    }
    if (!$app.WaitForExit(15000) -or $app.ExitCode -ne 0) { throw 'Launcher did not exit cleanly' }
    $events = Get-Content "$work/.state/recovery/diagnostics.jsonl" | ConvertFrom-Json
    $boot = $events | Where-Object action -eq 'start'
    $stop = @($events | Where-Object action -eq 'shutdown')
    if ($boot.status -ne 'pass' -or !$boot.ffmpegBundled -or !$boot.ffprobeBundled) { throw 'Runtime failed to start' }
    if ($stop.Count -ne 1 -or $stop[0].status -ne 'pass') { throw 'Expected one clean shutdown' }
    if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 17650) {
        throw 'Backend still listening after exit'
    }
    Write-Host 'Launcher exited, host released port 17650, one cleanup completed'

    $runtime = Get-ChildItem -Directory "$work/DJ Streaming Bridge/runtime"
    $desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
    $export = @'
const {writeDesktopLog} = require(process.argv[1]);
const {readDiagnostics} = require(process.argv[2]);
readDiagnostics(process.argv[3]).then(events => writeDesktopLog({clients: [], selected: [], audio: {}, events}))
  .then(({fileName}) => console.log(fileName));
'@
    $hostDir = "$($runtime.FullName)/src/host"
    $name = & "$($runtime.FullName)/node.exe" -e $export "$hostDir/panel/desktop-log.js" "$hostDir/diagnostics.js" "$work/.state/recovery"
    if ($LASTEXITCODE -ne 0 -or $name -notmatch '^DJ-Streaming-Bridge-[0-9TZ.a-f-]+\.zip$') { throw 'Desktop export failed' }
    $file = Join-Path $desktop $name
    $unzipped = Join-Path $work 'unzipped-log'
    try {
        Expand-Archive -LiteralPath $file -DestinationPath $unzipped -Force
        if (!(Select-String -Path (Join-Path $unzipped 'summary.txt') -Quiet -SimpleMatch 'action=shutdown')) { throw 'Desktop log missing shutdown event' }
        Write-Host 'Packaged runtime exported the shutdown event to the Windows desktop zip'
    } finally { Remove-Item -LiteralPath $file,$unzipped -Recurse -Force -ErrorAction SilentlyContinue }

    # Exercise a second launch from this test's isolated runtime with both optional tools absent.
    Remove-Item -LiteralPath "$($runtime.FullName)/ffmpeg.exe","$($runtime.FullName)/ffprobe.exe"
    $start.Arguments = 'panel --no-open'
    $start.Environment['BRIDGE_APP_MODE'] = '1'
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    if ($tray) { [void]$start.Environment.Remove('NODE_OPTIONS') }
    $app.Dispose()
    $app = [Diagnostics.Process]::Start($start)
    $line = $app.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(15)).GetAwaiter().GetResult()
    if ($line -notmatch 'http://127\.0\.0\.1:') { throw 'Panel did not start without media tools' }
    $app.StandardInput.WriteLine('shutdown')
    $app.StandardInput.Close()
    if (!$app.WaitForExit(15000) -or $app.ExitCode -ne 0) { throw 'Shutdown failed without media tools' }
    $events = Get-Content "$work/.state/recovery/diagnostics.jsonl" | ConvertFrom-Json
    $boots = @($events | Where-Object action -eq 'start')
    if ($boots.Count -ne 2 -or $boots[1].status -ne 'pass' -or $boots[1].ffmpegBundled -or $boots[1].ffprobeBundled) {
        throw 'Expected a second successful start without bundled media tools'
    }
    Write-Host 'The isolated launcher starts and exits without FFmpeg or FFprobe'
} finally {
    if (!$app.HasExited) { $app.Kill($true); $app.WaitForExit() }
    $app.Dispose()
    Remove-Item -LiteralPath $work -Recurse -Force
}
