# Talks to the Azure DevOps REST API for the widgets, so that the tokens never have
# to be stored in the web page. Organizations and tokens are passed as environment
# variables of this process only, because arguments are visible to other programs.
param(
  [Parameter(Mandatory)]
  [ValidateSet('badge', 'list', 'save', 'remove')]
  [string]$Action,

  [ValidateSet('reviews', 'mine', 'work', 'approvals')]
  [string]$Tab = 'reviews',

  [ValidateSet('active', 'all')]
  [string]$Filter = 'active',

  [ValidateRange(1, 1000)]
  [int]$Page = 1
)

$ErrorActionPreference = 'Stop'
$configPath = Join-Path $HOME '.glzr\zebar-azure-devops.json'
$curlPath = Join-Path $env:SystemRoot 'System32\curl.exe'
$api = 'https://dev.azure.com'
$releaseApi = 'https://vsrm.dev.azure.com'
$version = 'api-version=7.1'
$anonymousId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
$pageSize = 8 # Also set in azure-devops.jsx.
$chunkSize = 100
$maxWorkItems = 1000
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8

function Write-Result($result) {
  ConvertTo-Json $result -Depth 6 -Compress
}

function Read-Organizations {
  if (-not (Test-Path $configPath)) { return }
  (ConvertFrom-Json ([IO.File]::ReadAllText($configPath))).organizations | Where-Object { $_ }
}

function Save-Organizations($organizations) {
  [IO.File]::WriteAllText($configPath, (ConvertTo-Json @{ organizations = @($organizations) } -Depth 3), $utf8)
}

function Get-Authorization([string]$token) {
  "Basic $([Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$token")))"
}

function New-Request($organization, [string]$url, [string]$kind, $body) {
  @{ organization = $organization; url = $url; kind = $kind; body = $body; project = $null; status = 0; json = $null }
}

# Makes all requests at once with one curl process, and adds `status` and `json` to
# each. Redirects aren't followed: a rejected token is redirected to a sign-in page.
function Invoke-Requests($requests) {
  $requests = @($requests | Where-Object { $_ })
  if (-not $requests) { return }
  $folder = Join-Path ([IO.Path]::GetTempPath()) "zebar-azure-devops-$([Guid]::NewGuid())"
  $null = New-Item -ItemType Directory $folder
  try {
    $config = @(for ($index = 0; $index -lt $requests.Count; $index++) {
      $request = $requests[$index]
      @(
        "url = `"$($request.url)`""
        "output = `"$("$folder\$index" -replace '\\', '/')`""
        "header = `"Authorization: $($request.organization.authorization)`""
        'header = "Accept: application/json"'
        if ($request.body) {
          $json = ConvertTo-Json $request.body -Compress
          'header = "Content-Type: application/json"'
          "data = `"$($json -replace '\\', '\\' -replace '"', '\"')`""
        }
        'silent'
        'globoff'
        'compressed'
        'ssl-revoke-best-effort'
        'user-agent = "zebar-widget"'
        'max-time = 20'
        "write-out = `"$index\t%{http_code}\t%{exitcode}\n`""
      ) -join "`n"
    })

    # Without this, .NET can start the input with a byte order mark.
    [Console]::InputEncoding = $utf8
    $start = New-Object Diagnostics.ProcessStartInfo $curlPath, '-q --parallel --parallel-max 20 --config -'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $curl = [Diagnostics.Process]::Start($start)
    $output = $curl.StandardOutput.ReadToEndAsync()
    $curl.StandardInput.Write(($config -join "`nnext`n") + "`n")
    $curl.StandardInput.Close()

    foreach ($line in $output.Result -split "`n") {
      $fields = $line.Trim() -split "`t"
      # A response that was cut off is as good as no response.
      if ($fields.Count -lt 3 -or $fields[2] -ne '0') { continue }
      $request = $requests[[int]$fields[0]]
      $request.status = [int]$fields[1]
      if ($request.status -ne 200) { continue }
      try {
        $request.json = ConvertFrom-Json ([IO.File]::ReadAllText("$folder\$($fields[0])"))
      } catch {
        $request.status = 0
      }
    }
  } finally {
    Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# What went wrong for an organization whose token was accepted, if anything. Projects
# can have Repos or Pipelines turned off, so some may refuse as long as others answer.
function Get-Failure($requests) {
  $statuses = @($requests | ForEach-Object { $_.status })
  if (-not $statuses) { return }
  if ($statuses | Where-Object { $_ -in 203, 302, 401 }) { return 'forbidden' }
  if ($statuses | Where-Object { $_ -notin 200, 403, 404 }) { return 'unavailable' }
  if ($statuses -contains 403 -and $statuses -notcontains 200) { return 'forbidden' }
}

# Adds the authorization and the projects to each organization, or an error.
function Connect-Organizations($organizations) {
  $requests = @(foreach ($organization in $organizations) {
    try {
      $secureToken = ConvertTo-SecureString $organization.token
      $token = (New-Object System.Net.NetworkCredential '', $secureToken).Password
      $organization.authorization = Get-Authorization $token
      New-Request $organization "$api/$($organization.name)/_apis/projects?stateFilter=wellFormed&`$top=1000&$version"
    } catch {
      $organization.error = 'bad-token'
    }
  })
  Invoke-Requests $requests
  foreach ($request in $requests) {
    switch ($request.status) {
      200 { $request.organization.projects = @($request.json.value) }
      { $_ -in 203, 302, 401, 403 } { $request.organization.error = 'bad-token' }
      404 { $request.organization.error = 'no-organization' }
      default { $request.organization.error = 'unavailable' }
    }
  }
}

function New-PullRequestRequests($organization, [string]$tab, [string]$filter, [int]$needed) {
  $person = if ($tab -eq 'mine') { 'creatorId' } else { 'reviewerId' }
  foreach ($project in $organization.projects) {
    for ($skip = 0; $skip -lt $needed; $skip += $chunkSize) {
      $request = New-Request $organization ("$api/$($organization.name)/$($project.id)/_apis/git/pullrequests" +
        "?searchCriteria.status=$filter&searchCriteria.$person=$($organization.userId)&`$top=$chunkSize&`$skip=$skip&$version") 'pull'
      $request.project = $project.name
      $request.limit = $chunkSize
      $request
    }
  }
}

function New-ApprovalRequests($organization, [string]$filter, [int]$needed) {
  $limit = [Math]::Max($chunkSize, $needed)
  $user = $organization.userId
  # Classic releases have no filter for every status.
  $statuses = if ($filter -eq 'all') { 'pending', 'approved', 'rejected' } else { 'pending' }
  $state = if ($filter -eq 'all') { '' } else { '&state=pending' }
  foreach ($project in $organization.projects) {
    $path = "$($organization.name)/$($project.id)/_apis"
    $requests = @(
      New-Request $organization "$api/$path/pipelines/approvals?userIds=$user$state&top=$limit&$version" 'pipeline'
      foreach ($status in $statuses) {
        New-Request $organization ("$releaseApi/$path/release/approvals?assignedToFilter=$user&includeMyGroupApprovals=true" +
          "&statusFilter=$status&top=$limit&$version") 'release'
      }
    )
    foreach ($request in $requests) {
      $request.project = $project.name
      $request.limit = $limit
      $request
    }
  }
}

function ConvertTo-Item($request, $value) {
  $organization = $request.organization
  $item = [ordered]@{ kind = $request.kind; organization = $organization.name; project = $request.project; id = $value.id }
  switch ($request.kind) {
    'pull' {
      $mine = $value.reviewers | Where-Object { $_.id -eq $organization.userId } | Select-Object -First 1
      $item.id = $value.pullRequestId
      $item.title = $value.title
      $item.date = $value.creationDate
      $item.status = $value.status
      $item.repo = $value.repository.name
      $item.author = $value.createdBy.displayName
      $item.draft = [bool]$value.isDraft
      $item.conflicts = $value.mergeStatus -eq 'conflicts'
      $item.vote = if ($mine) { [int]$mine.vote } else { $null }
      # Teams get the votes of their members, which would count those twice.
      $item.votes = @($value.reviewers | Where-Object { $_ -and -not $_.isContainer } | ForEach-Object { [int]$_.vote })
      $item.waiting = $value.status -eq 'active' -and -not $value.isDraft -and [bool]$mine -and
        $mine.vote -eq 0 -and -not $mine.hasDeclined
    }
    'work' {
      $item.project = $value.fields.'System.TeamProject'
      $item.title = $value.fields.'System.Title'
      $item.date = $value.fields.'System.ChangedDate'
      $item.status = $value.fields.'System.State'
      $item.type = $value.fields.'System.WorkItemType'
    }
    'pipeline' {
      # The run isn't in the documentation of the API, so do without when it's missing.
      $run = $value.pipeline.owner
      $item.title = if ($value.pipeline.name) { $value.pipeline.name } else { 'Pipeline approval' }
      $item.date = $value.createdOn
      $item.status = $value.status
      $item.run = $run.name
      $item.runId = $run.id
    }
    'release' {
      $item.title = $value.releaseDefinition.name
      $item.date = $value.createdOn
      $item.status = $value.status
      $item.run = @($value.release.name, $value.releaseEnvironment.name | Where-Object { $_ }) -join ' to '
      $item.runId = $value.release.id
    }
  }
  $item
}

function Get-Items($requests) {
  foreach ($request in $requests) {
    foreach ($value in $request.json.value) {
      if ($value) { ConvertTo-Item $request $value }
    }
  }
}

$name = "$env:ZEBAR_DEVOPS_ORGANIZATION"
$saved = @(Read-Organizations)

if ($Action -eq 'remove') {
  Save-Organizations @($saved | Where-Object { $_.name -ne $name })
  Write-Result @{ saved = $true }
  return
}

if ($Action -eq 'save') {
  if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9-]*$') {
    Write-Result @{ error = 'no-organization' }
    return
  }
  $organization = @{ authorization = Get-Authorization $env:ZEBAR_DEVOPS_TOKEN }
  $user = New-Request $organization "$api/$name/_apis/connectionData"
  $projects = New-Request $organization "$api/$name/_apis/projects?`$top=1&$version"
  Invoke-Requests @($user, $projects)
  # Organizations with public projects accept a wrong token, as an anonymous user.
  $userId = $user.json.authenticatedUser.id
  $isKnown = $userId -and $userId -ne $anonymousId
  $code = if ($user.status -eq 404) { 'no-organization' }
    elseif ($user.status -eq 0 -or $user.status -ge 429) { 'unavailable' }
    elseif (-not $isKnown) { 'bad-token' }
    elseif ($projects.status -in 203, 302, 401, 403) { 'forbidden' }
    elseif ($projects.status -ne 200) { 'unavailable' }
  if ($code) {
    Write-Result @{ error = $code }
    return
  }
  # Encrypted by Windows for the current user on this PC.
  $entry = [ordered]@{
    name = $name
    userId = $userId
    token = ConvertTo-SecureString $env:ZEBAR_DEVOPS_TOKEN -AsPlainText -Force | ConvertFrom-SecureString
  }
  # Keeps its place in the list when only the token changes.
  $isNew = -not ($saved | Where-Object { $_.name -eq $name })
  Save-Organizations @(
    $saved | ForEach-Object { if ($_.name -eq $name) { $entry } else { $_ } }
    if ($isNew) { $entry }
  )
  Write-Result @{ saved = $true }
  return
}

$organizations = @($saved | Where-Object { -not $name -or $_.name -eq $name } | ForEach-Object {
  @{ name = $_.name; userId = $_.userId; token = $_.token; authorization = $null; projects = @(); error = $null }
})
Connect-Organizations $organizations
$connected = @($organizations | Where-Object { -not $_.error })

if ($Action -eq 'badge') {
  $pulls = @($connected | ForEach-Object { New-PullRequestRequests $_ 'reviews' 'active' $chunkSize })
  $approvals = @($connected | ForEach-Object { New-ApprovalRequests $_ 'active' $chunkSize })
  Invoke-Requests ($pulls + $approvals)
  Write-Result @{ organizations = @(foreach ($organization in $organizations) {
    $ownPulls = @($pulls | Where-Object { $_.organization -eq $organization })
    $ownApprovals = @($approvals | Where-Object { $_.organization -eq $organization })
    # Tokens without access to pipelines are fine: only the tab itself says so.
    $approvalFailure = Get-Failure $ownApprovals
    $failure = @($organization.error, (Get-Failure $ownPulls), ($approvalFailure | Where-Object { $_ -ne 'forbidden' })) |
      Where-Object { $_ } | Select-Object -First 1
    [ordered]@{
      name = $organization.name
      reviews = @(Get-Items $ownPulls | Where-Object { $_.waiting }).Count
      approvals = @(Get-Items $ownApprovals).Count
      error = "$failure" # A string, because nothing would become an empty object.
    }
  }) }
  return
}

# The organizations and projects are sorted together, so the first pages of each are
# needed to know what is on this page. One item more tells whether there is a next page.
$needed = $Page * $pageSize + 1
$total = 0
$isComplete = $true

if ($Tab -eq 'work') {
  # Names of finished states differ between processes. These are the built-in ones.
  $where = '[System.AssignedTo] = @Me'
  if ($Filter -eq 'active') { $where += " AND [System.State] NOT IN ('Closed', 'Done', 'Completed', 'Inactive', 'Removed')" }
  $query = @{ query = "SELECT [System.Id] FROM WorkItems WHERE $where ORDER BY [System.ChangedDate] DESC" }
  $queries = @($connected | ForEach-Object {
    New-Request $_ "$api/$($_.name)/_apis/wit/wiql?`$top=$maxWorkItems&$version" 'query' $query
  })
  Invoke-Requests $queries
  $requests = @(foreach ($request in $queries) {
    $ids = @($request.json.workItems | Where-Object { $_ } | ForEach-Object { $_.id })
    $total += $ids.Count
    $wanted = @($ids | Select-Object -First $needed)
    # The API returns at most 200 at once.
    for ($skip = 0; $skip -lt $wanted.Count; $skip += 200) {
      New-Request $request.organization "$api/$($request.organization.name)/_apis/wit/workitemsbatch?$version" 'work' @{
        ids = @($wanted | Select-Object -Skip $skip -First 200)
        fields = 'System.Title', 'System.State', 'System.WorkItemType', 'System.TeamProject', 'System.ChangedDate'
        errorPolicy = 'omit'
      }
    }
  })
  Invoke-Requests $requests
  $checked = $queries + $requests
} else {
  $requests = @(foreach ($organization in $connected) {
    if ($Tab -eq 'approvals') { New-ApprovalRequests $organization $Filter $needed }
    else { New-PullRequestRequests $organization $Tab $Filter $needed }
  })
  Invoke-Requests $requests
  foreach ($request in $requests) {
    $count = @($request.json.value | Where-Object { $_ }).Count
    $total += $count
    # A full response can have more behind it, unless a next one was requested too.
    $request.isFull = $count -ge $request.limit
  }
  $last = @{}
  foreach ($request in $requests) { $last[($request.url -replace '&\$skip=\d+', '')] = $request }
  $isComplete = -not ($last.Values | Where-Object { $_.isFull })
  $checked = $requests
}

$items = @(Get-Items $requests | Sort-Object { [datetime]$_.date } -Descending)
Write-Result @{
  items = @($items | Select-Object -Skip (($Page - 1) * $pageSize) -First $pageSize)
  hasMore = $total -gt $Page * $pageSize
  pageCount = if ($isComplete) { [Math]::Max(1, [Math]::Ceiling($total / $pageSize)) } else { $null }
  errors = @(foreach ($organization in $organizations) {
    $failure = if ($organization.error) { $organization.error } else {
      Get-Failure @($checked | Where-Object { $_.organization -eq $organization })
    }
    if ($failure) { @{ organization = $organization.name; error = $failure } }
  })
}
