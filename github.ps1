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
$ProgressPreference = 'SilentlyContinue'
$tokenPath = Join-Path $HOME '.glzr\zebar-github-notifications-token.txt'
$api = 'https://api.github.com/notifications'

function Write-Result($result) {
  ConvertTo-Json $result -Depth 5 -Compress
}

function Get-NotificationPage([string]$url) {
  $response = Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 20 -Headers @{
    Authorization = "Bearer $token"
    Accept = 'application/vnd.github+json'
    'User-Agent' = 'zebar-widget'
  }
  $link = "$($response.Headers['Link'])"
  $next = $null
  if ($link -match '<(https://api\.github\.com/[^>]+)>;\s*rel="next"') {
    $next = $Matches[1]
  }
  $lastPage = $null
  if ($link -match '[?&]page=(\d+)[^>]*>;\s*rel="last"') {
    $lastPage = [int]$Matches[1]
  }
  # Assigned first because Windows PowerShell emits a parsed array as one object.
  $threads = ConvertFrom-Json $response.Content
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

[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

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
} catch {
  Write-Result @{ error = 'bad-token' }
  return
}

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
  $status = 0
  if ($_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response) {
    $status = [int]$_.Exception.Response.StatusCode
  }
  $code = switch ($status) {
    401 { 'bad-token' }
    403 { 'forbidden' }
    429 { 'forbidden' }
    default { 'unavailable' }
  }
  Write-Result @{ error = $code }
}
