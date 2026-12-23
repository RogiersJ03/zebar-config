# Runs the health checks for the widgets and reads and writes their config file.
# Requests are made here because Zebar caches the ones made by a widget.
param(
  [Parameter(Mandatory)]
  [ValidateSet('check', 'read', 'save', 'edit')]
  [string]$Action
)

$ErrorActionPreference = 'Stop'
$configPath = Join-Path $HOME '.glzr\zebar-health-checks.json'
$defaultConfig = "{`n  `"intervalSeconds`": 60,`n  `"timeoutSeconds`": 10,`n  `"checks`": []`n}`n"
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8

function Write-Result($result) {
  ConvertTo-Json $result -Depth 5 -Compress
}

function Get-Reason($exception) {
  while ($exception.InnerException) { $exception = $exception.InnerException }
  $exception.Message
}

function Read-ConfigText {
  if (Test-Path $configPath) { [IO.File]::ReadAllText($configPath) } else { $defaultConfig }
}

if ($Action -eq 'read') {
  Write-Result @{ text = Read-ConfigText }
  return
}

if ($Action -eq 'save') {
  [IO.File]::WriteAllText($configPath, $env:ZEBAR_HEALTH_CONFIG, $utf8)
  Write-Result @{ saved = $true }
  return
}

if ($Action -eq 'edit') {
  if (-not (Test-Path $configPath)) { [IO.File]::WriteAllText($configPath, $defaultConfig, $utf8) }
  try { Invoke-Item $configPath } catch { Start-Process notepad.exe "`"$configPath`"" }
  Write-Result @{ opened = $true }
  return
}

try {
  $config = ConvertFrom-Json (Read-ConfigText)
  $interval = if ($config.intervalSeconds) { [Math]::Max(10, [int]$config.intervalSeconds) } else { 60 }
  $timeout = if ($config.timeoutSeconds) { [Math]::Max(1, [int]$config.timeoutSeconds) } else { 10 }
  $checks = @($config.checks | Where-Object { $_ })
} catch {
  Write-Result @{ error = 'bad-config' }
  return
}

Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::DefaultConnectionLimit = 100
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# Start every check at once, then wait for them together.
$jobs = @(foreach ($check in $checks) {
  $job = @{
    check = $check
    expected = @($check.expectedStatus | Where-Object { $_ })
    timer = [Diagnostics.Stopwatch]::StartNew()
    task = $null
    client = $null
    healthy = $false
    detail = $null
  }
  try {
    $uri = [Uri]"$($check.url)"
    if ($uri.Scheme -eq 'tcp' -and $uri.Port -gt 0) {
      $job.client = New-Object Net.Sockets.TcpClient
      $job.task = $job.client.ConnectAsync($uri.DnsSafeHost, $uri.Port)
    } elseif ($uri.Scheme -in 'http', 'https') {
      $handler = New-Object Net.Http.HttpClientHandler
      # Follow redirects, unless the redirect itself is what is expected.
      $handler.AllowAutoRedirect = -not ($job.expected | Where-Object { $_ -ge 300 -and $_ -lt 400 })
      $job.client = New-Object Net.Http.HttpClient $handler
      $job.client.DefaultRequestHeaders.UserAgent.ParseAdd('zebar-health-check')
      $job.task = $job.client.GetAsync($uri, [Net.Http.HttpCompletionOption]::ResponseHeadersRead)
    } else {
      $job.detail = 'Use an http://, https:// or tcp://host:port address'
    }
  } catch {
    $job.detail = Get-Reason $_.Exception
  }
  $job
})

$pending = @($jobs | Where-Object { $_.task })
while ($pending) {
  foreach ($job in $pending) {
    if ($job.task.IsCompleted) {
      $job.timer.Stop()
      if ($job.task.IsFaulted) {
        $job.detail = Get-Reason $job.task.Exception
      } elseif ($job.client -is [Net.Sockets.TcpClient]) {
        $job.healthy = $true
        $job.detail = 'Connected'
      } else {
        $status = [int]$job.task.Result.StatusCode
        $job.healthy = if ($job.expected) { $job.expected -contains $status } else { $status -ge 200 -and $status -lt 300 }
        $job.detail = "HTTP $status"
        if ($job.expected -and -not $job.healthy) { $job.detail += ", expected $($job.expected -join ' or ')" }
      }
    } elseif ($job.timer.Elapsed.TotalSeconds -ge $timeout) {
      $job.timer.Stop()
      $job.detail = "No response within $timeout s"
    }
  }
  # Also cancels the requests that timed out.
  $pending | Where-Object { -not $_.timer.IsRunning } | ForEach-Object { $_.client.Dispose() }
  $pending = @($pending | Where-Object { $_.timer.IsRunning })
  if ($pending) { Start-Sleep -Milliseconds 15 }
}

$results = @(foreach ($job in $jobs) {
  [ordered]@{
    name = "$($job.check.name)"
    url = "$($job.check.url)"
    expectedStatus = $job.expected
    healthy = [bool]$job.healthy
    detail = $job.detail
    milliseconds = [int]$job.timer.ElapsedMilliseconds
  }
})
Write-Result @{ checks = $results; intervalSeconds = $interval }
