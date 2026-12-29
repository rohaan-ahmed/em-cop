param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = Join-Path $root '.venv\Scripts\python.exe'
$devScript = Join-Path $PSScriptRoot 'dev.py'
$url = 'http://127.0.0.1:5173'
$logDir = Join-Path $root 'artifacts'
$stderr = Join-Path $logDir 'launcher-error.log'

function Test-LocalPort([int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $client.Connect('127.0.0.1', $port)
        return $true
    } catch [System.Net.Sockets.SocketException] {
        return $false
    } finally {
        $client.Dispose()
    }
}

# Serialize double-clicks for this checkout. Windows releases abandoned mutexes.
$hash = [System.Security.Cryptography.SHA256]::Create()
$key = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToUpperInvariant()))).Replace('-', '')
$hash.Dispose()
$mutex = New-Object System.Threading.Mutex($false, "Local\EM-COP-$key")
$locked = $false
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { return }

    if (!(Test-Path -LiteralPath $python) -or !(Get-Command node -ErrorAction SilentlyContinue) -or
        !(Test-Path -LiteralPath (Join-Path $root 'frontend\node_modules\vite\bin\vite.js'))) {
        throw 'Install the local dependencies using the Windows setup steps in README.md.'
    }

    # Match this checkout's virtual environment and the exact launcher argument.
    # The virtual environment redirector can repeat the command in its child.
    $exePattern = [regex]::Escape($python)
    $scriptPattern = [regex]::Escape($devScript)
    $pattern = '^(?:"{0}"|{0})\s+(?:"?scripts[\\/]dev\.py"?|"{1}"|{1})(?:\s|$)' -f $exePattern, $scriptPattern
    $previous = @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |
        Where-Object { $_.CommandLine -match $pattern })
    $previousIds = @($previous.ProcessId)
    foreach ($process in $previous) {
        if ($process.ParentProcessId -in $previousIds) { continue }
        & taskkill.exe /PID $process.ProcessId /T /F | Out-Null
        if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue)) {
            throw "Could not stop the previous EM-COP launcher (PID $($process.ProcessId))."
        }
    }

    foreach ($port in 8001, 8002, 5173) {
        if (Test-LocalPort $port) { throw "Port $port is already in use. Check which application owns it, then try again." }
    }

    New-Item -Path $logDir -ItemType Directory -Force | Out-Null
    $launcher = Start-Process -FilePath $python -ArgumentList ('"{0}"' -f $devScript) `
        -WorkingDirectory $root -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $logDir 'launcher.log') -RedirectStandardError $stderr

    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $deadline) {
        $launcher.Refresh()
        if ($launcher.HasExited) { throw "EM-COP exited during startup. See $stderr" }
        $state = $null
        try { $state = Invoke-RestMethod "$url/api/state" -TimeoutSec 2 } catch { }
        if ($state.pipeline.connected) {
            if (-not $NoBrowser) { Start-Process $url }
            return
        }
        Start-Sleep -Milliseconds 400
    }
    throw "EM-COP did not become ready within 30 seconds. See $stderr"
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
