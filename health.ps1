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
$curlPath = Join-Path $env:SystemRoot 'System32\curl.exe'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8

function Write-Result($result) {
  ConvertTo-Json $result -Depth 5 -Compress
}

function Get-Reason($exception) {
  while ($exception.InnerException) { $exception = $exception.InnerException }
  $exception.Message
}

# Where an address is: on this PC, on the local network or on the internet.
function Get-Scope($uri) {
  if ($uri.IsLoopback) { return 'pc' }
  $hostName = $uri.DnsSafeHost
  $ip = $null
  if ([Net.IPAddress]::TryParse($hostName, [ref]$ip)) {
    $bytes = $ip.GetAddressBytes()
    $isLocal = if ($bytes.Length -eq 4) {
      $bytes[0] -eq 10 -or
        ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
        ($bytes[0] -eq 192 -and $bytes[1] -eq 168) -or
        ($bytes[0] -eq 169 -and $bytes[1] -eq 254)
    } else {
      $ip.IsIPv6LinkLocal -or ($bytes[0] -band 0xfe) -eq 0xfc
    }
  } else {
    $isLocal = $hostName -notmatch '\.' -or $hostName -match '\.(local|lan|home|internal|home\.arpa)$'
  }
  if ($isLocal) { 'network' } else { 'internet' }
}

# Virtual switches are always up, but have no gateway.
function Test-Network {
  try {
    [bool]([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
      $_.OperationalStatus -eq 'Up' -and $_.NetworkInterfaceType -ne 'Loopback' -and
        $_.GetIPProperties().GatewayAddresses.Count -gt 0
    })
  } catch { $true }
}

# What Windows itself reports, so that nothing has to be requested.
function Test-Internet {
  try {
    $type = [Type]::GetTypeFromCLSID('DCB00C01-570F-4A9B-8D69-199FDBA5723B')
    [bool][Activator]::CreateInstance($type).IsConnectedToInternet
  } catch { $true }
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

# An address for curl's config, with an international host name in its ASCII form.
function Get-CurlUrl($uri) {
  if ($uri.IdnHost -eq $uri.DnsSafeHost) { return $uri.AbsoluteUri }
  $builder = New-Object UriBuilder $uri
  $builder.Host = $uri.IdnHost
  $builder.Uri.AbsoluteUri
}

# Start every check at once, then wait for them together. Both kinds of checks try
# IPv4 and IPv6 side by side, because .NET waits for one to time out before trying
# the other, which takes too long on a network where IPv6 doesn't work.
$requests = @()
$jobs = @(foreach ($check in $checks) {
  $job = @{
    check = $check
    expected = @($check.expectedStatus | Where-Object { $_ })
    timer = [Diagnostics.Stopwatch]::StartNew()
    lookup = $null
    connections = $null
    requested = $false
    healthy = $false
    unknown = $false
    scope = $null
    answered = $false
    detail = $null
    milliseconds = 0
  }
  try {
    $uri = [Uri]"$($check.url)"
    $job.scope = Get-Scope $uri
    if ($uri.Scheme -eq 'tcp' -and $uri.Port -gt 0) {
      $job.lookup = [Net.Dns]::GetHostAddressesAsync($uri.DnsSafeHost)
      $job.port = $uri.Port
      $job.requested = $true
    } elseif ($uri.Scheme -in 'http', 'https') {
      # Follow redirects, unless the redirect itself is what is expected.
      $job.redirects = -not ($job.expected | Where-Object { $_ -ge 300 -and $_ -lt 400 })
      $request = @(
        "url = `"$(Get-CurlUrl $uri)`""
        'output = "NUL"'
        'silent'
        'globoff'
        'ssl-revoke-best-effort'
        'user-agent = "zebar-health-check"'
        "max-time = $timeout"
        "write-out = `"$($requests.Count)\t%{http_code}\t%{exitcode}\t%{time_total}\t%{errormsg}\n`""
        if ($job.redirects) { 'location' }
      ) -join "`n"
      $job.request = $requests.Count
      $requests += $request
      $job.requested = $true
    } else {
      $job.detail = 'Use an http://, https:// or tcp://host:port address'
    }
  } catch {
    $job.detail = Get-Reason $_.Exception
  }
  $job
})

# One curl process makes all requests. They are passed as input instead of arguments,
# which are visible to other programs.
if ($requests) {
  # Without this, .NET can start the input with a byte order mark.
  [Console]::InputEncoding = $utf8
  $start = New-Object Diagnostics.ProcessStartInfo $curlPath, '-q --parallel --parallel-immediate --parallel-max 100 --config -'
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.StandardOutputEncoding = $utf8
  $curl = [Diagnostics.Process]::Start($start)
  $curlOutput = $curl.StandardOutput.ReadToEndAsync()
  $curl.StandardInput.Write(($requests -join "`nnext`n") + "`n")
  $curl.StandardInput.Close()
}

$pending = @($jobs | Where-Object { $_.lookup })
while ($pending) {
  foreach ($job in $pending) {
    if (-not $job.connections -and $job.lookup.Status -eq 'RanToCompletion') {
      $job.connections = @(foreach ($address in $job.lookup.Result) {
        $client = New-Object Net.Sockets.TcpClient $address.AddressFamily
        @{ client = $client; task = $client.ConnectAsync($address, $job.port) }
      })
    }
    $tasks = @($job.connections | Where-Object { $_ } | ForEach-Object { $_.task })
    if ($tasks | Where-Object { $_.Status -eq 'RanToCompletion' }) {
      $job.timer.Stop()
      $job.answered = $true
      $job.healthy = $true
      $job.detail = 'Connected'
    } elseif ($job.lookup.IsFaulted) {
      $job.timer.Stop()
      $job.detail = Get-Reason $job.lookup.Exception
    } elseif ($tasks -and -not ($tasks | Where-Object { -not $_.IsFaulted })) {
      $job.timer.Stop()
      $job.detail = Get-Reason $tasks[0].Exception
    } elseif ($job.timer.Elapsed.TotalSeconds -ge $timeout) {
      $job.timer.Stop()
      $job.detail = "No response within $timeout s"
    }
    if (-not $job.timer.IsRunning) {
      $job.milliseconds = [int]$job.timer.ElapsedMilliseconds
      # Also cancels the connections that are still being made.
      $job.connections | Where-Object { $_ } | ForEach-Object { $_.client.Dispose() }
    }
  }
  $pending = @($pending | Where-Object { $_.timer.IsRunning })
  if ($pending) { Start-Sleep -Milliseconds 15 }
}

if ($requests) {
  $responses = @{}
  foreach ($line in $curlOutput.Result -split "`n") {
    $fields = $line.Trim() -split "`t", 5
    if ($fields.Count -ge 4) { $responses[[int]$fields[0]] = $fields }
  }
  foreach ($job in $jobs | Where-Object { $null -ne $_.request }) {
    $fields = $responses[$job.request]
    if (-not $fields) {
      $job.detail = 'curl could not make the request'
      continue
    }
    $status = [int]$fields[1]
    $exitCode = [int]$fields[2]
    $job.milliseconds = [int]([double]::Parse($fields[3], [Globalization.CultureInfo]::InvariantCulture) * 1000)
    # Only the status matters, so a body that fails or never ends is fine. A redirect
    # that couldn't be followed isn't an answer.
    $isUnfollowed = $exitCode -ne 0 -and $job.redirects -and $status -ge 300 -and $status -lt 400
    if ($status -gt 0 -and -not $isUnfollowed) {
      $job.answered = $true
      $job.healthy = if ($job.expected) { $job.expected -contains $status } else { $status -ge 200 -and $status -lt 300 }
      $job.detail = "HTTP $status"
      if ($job.expected -and -not $job.healthy) { $job.detail += ", expected $($job.expected -join ' or ')" }
    } elseif ($exitCode -eq 28) {
      $job.detail = "No response within $timeout s"
    } else {
      $job.detail = if ($fields[4]) { $fields[4] } else { "curl error $exitCode" }
    }
  }
}
# Without a connection, no answer says nothing about the service itself.
$unanswered = @($jobs | Where-Object { $_.requested -and -not $_.answered -and $_.scope -ne 'pc' })
if ($unanswered) {
  $hasNetwork = Test-Network
  $hasInternet = Test-Internet
  foreach ($job in $unanswered) {
    if ($job.scope -eq 'network' -and -not $hasNetwork) {
      $job.unknown = $true
      $job.detail = 'no network connection'
    } elseif ($job.scope -eq 'internet' -and -not $hasInternet) {
      $job.unknown = $true
      $job.detail = 'no internet connection'
    }
  }
}

$results = @(foreach ($job in $jobs) {
  [ordered]@{
    name = "$($job.check.name)"
    url = "$($job.check.url)"
    expectedStatus = $job.expected
    healthy = [bool]$job.healthy
    unknown = $job.unknown
    detail = $job.detail
    milliseconds = $job.milliseconds
  }
})
Write-Result @{ checks = $results; intervalSeconds = $interval }
