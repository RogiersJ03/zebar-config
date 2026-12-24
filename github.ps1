# Talks to the GitHub notifications API for the widgets, so that the token never
# has to be stored in the web page. The popup passes a new token to `save`.
param(
  [Parameter(Mandatory)]
  [ValidateSet('save', 'unread', 'all')]
  [string]$Action,

  [ValidateRange(1, 100000)]
  [int]$Page = 1
)

$ErrorActionPreference = 'Stop'
$tokenPath = Join-Path $HOME '.glzr\zebar-github-notifications-token.txt'
$curlPath = Join-Path $env:SystemRoot 'System32\curl.exe'
$utf8 = New-Object System.Text.UTF8Encoding $false
$api = 'https://api.github.com/notifications'

function Write-Result($result) {
  ConvertTo-Json $result -Depth 5 -Compress
}

function Get-NotificationPage([string]$url) {
  # curl quickly falls back to IPv4 when IPv6 doesn't work, unlike Invoke-WebRequest.
  # The token is passed as input, because arguments are visible to other programs.
  $output = @(@"
url = "$url"
silent
globoff
ssl-revoke-best-effort
max-time = 20
user-agent = "zebar-widget"
header = "Authorization: Bearer $token"
header = "Accept: application/vnd.github+json"
write-out = "\n%{http_code}\t%header{link}"
"@ | & $curlPath -q --config -)
  $exitCode = $LASTEXITCODE
  $status, $link = "$($output[-1])" -split "`t", 2
  $script:status = [int]$status
  if ($exitCode -ne 0 -or $script:status -ne 200) { throw 'The request failed.' }
  $content = $output[0..($output.Count - 2)] -join "`n"
  $next = $null
  if ($link -match '<(https://api\.github\.com/[^>"\\]+)>;\s*rel="next"') {
    $next = $Matches[1]
  }
  $lastPage = $null
  if ($link -match '[?&]page=(\d+)[^>]*>;\s*rel="last"') {
    $lastPage = [int]$Matches[1]
  }
  # Assigned first because Windows PowerShell emits a parsed array as one object.
  $threads = ConvertFrom-Json $content
  $items = @(foreach ($thread in $threads) {
    [ordered]@{
      id = $thread.id
      unread = $thread.unread
      reason = $thread.reason
      updatedAt = $thread.updated_at
      title = $thread.subject.title
      type = $thread.subject.type
      url = $thread.subject.url
      commentUrl = $thread.subject.latest_comment_url
      repo = $thread.repository.full_name
      repoUrl = $thread.repository.html_url
    }
  })
  @{ items = $items; next = $next; lastPage = $lastPage }
}

[Console]::OutputEncoding = $utf8
# Without this, .NET can start the input of curl with a byte order mark.
[Console]::InputEncoding = $utf8

if ($Action -eq 'save') {
  # Passed as an environment variable of this process only, because arguments are
  # visible to other programs. Encrypted by Windows for the current user on this PC.
  ConvertTo-SecureString $env:ZEBAR_GITHUB_TOKEN -AsPlainText -Force |
    ConvertFrom-SecureString |
    Set-Content $tokenPath -Encoding Ascii
  Write-Result @{ saved = $true }
  return
}

if (-not (Test-Path $tokenPath)) {
  Write-Result @{ error = 'no-token' }
  return
}

try {
  $secureToken = ConvertTo-SecureString (Get-Content $tokenPath -Raw).Trim()
  $token = (New-Object System.Net.NetworkCredential '', $secureToken).Password
  # Anything else could add options to the config of curl.
  if ($token -notmatch '\A[\w.-]+\z') { throw 'Not a token.' }
} catch {
  Write-Result @{ error = 'bad-token' }
  return
}

$status = 0
try {
  if ($Action -eq 'all') {
    $result = Get-NotificationPage "${api}?all=true&per_page=8&page=$Page"
    # GitHub leaves out the last page number when everything fits on one page.
    $pageCount = if ($result.lastPage) { $result.lastPage } elseif (-not $result.next) { $Page }
    Write-Result @{ items = $result.items; hasMore = [bool]$result.next; pageCount = $pageCount }
    return
  }

  $items = @()
  $url = "${api}?per_page=50"
  while ($url) {
    $result = Get-NotificationPage $url
    $items += $result.items
    $url = $result.next
  }
  Write-Result @{ items = $items }
} catch {
  $code = switch ($status) {
    401 { 'bad-token' }
    403 { 'forbidden' }
    429 { 'forbidden' }
    default { 'unavailable' }
  }
  Write-Result @{ error = $code }
}
