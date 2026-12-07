$ErrorActionPreference = 'Stop'
$runbook = Join-Path $PSScriptRoot 'roar-cost-cutoff.ps1'
$resource = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/roar-test/providers/Microsoft.App/containerApps/roar-test'
$state = @{ Status = 'Running'; Power = 2; Stops = 0; Interval = 'PT1H'; StopCode = 202 }

function Disable-AzContextAutosave { param($Scope) }
function Connect-AzAccount { param([switch]$Identity, $Subscription) @{ Context = 'mock identity' } }

function Invoke-AzRestMethod {
    param($Path, $Method, $DefaultProfile)
    if ($DefaultProfile -ne 'mock identity') { throw 'Wrong Azure context.' }
    if ($Method -eq 'POST') {
        if ($Path -ne "$resource/stop?api-version=2025-07-01") { throw 'Unexpected write target.' }
        $state.Stops += 1
        return @{ StatusCode = $state.StopCode }
    }
    if ($Method -ne 'GET') { throw 'Unexpected method.' }
    if ($Path -like '*metricnames=*' -and [uri]::UnescapeDataString($Path) -notmatch 'timespan=\d{4}-\d{2}-01T00:00:00Z/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z&') {
        throw 'Expected a month-to-date UTC metrics query.'
    }
    $body = switch -Wildcard ($Path) {
        '*metricnames=Replicas*' {
            @{ interval = $state.Interval; value = @(@{
                name = @{ value = 'Replicas' }; timeseries = @(@{ data = @(@{ maximum = 1 }, @{}, @{ maximum = ($state.Power - 1) }) })
            }) }
        }
        '*metricnames=Requests,TxBytes*' {
            @{ interval = 'PT1H'; value = @(
                @{ name = @{ value = 'Requests' }; timeseries = @(@{ data = @(@{ total = 1200000 }, @{}, @{ total = 800000 }) }) },
                @{ name = @{ value = 'TxBytes' }; timeseries = @(@{ data = @(@{ total = 3000000000 }) }) }
            ) }
        }
        default {
            @{ properties = @{
                runningStatus = $state.Status; workloadProfileName = 'Consumption'; template = @{
                    scale = @{ maxReplicas = 1 }; containers = @(@{ resources = @{ cpu = 0.5; memory = '1Gi' } })
                }
            } }
        }
    }
    return @{ StatusCode = 200; Content = ($body | ConvertTo-Json -Depth 10 -Compress) }
}

function Assert-Equal($Actual, $Expected, [string]$Reason) {
    if ($Actual -ne $Expected) { throw "$Reason (expected '$Expected', got '$Actual')." }
}

$report = & $runbook -AppResourceId $resource -Enforce $true | ConvertFrom-Json
Assert-Equal $report.decision 'below-limit' 'Low usage keeps the app running'
Assert-Equal $report.computeUsd 0.108 'Active compute estimate'
Assert-Equal $report.requestsUsd 0.8 'HTTP request estimate'
Assert-Equal $report.outboundUsd 0.261 'Outbound bandwidth estimate'
$month = [DateTimeOffset]::Parse($report.monthStartUtc)
$registry = [DateTime]::DaysInMonth($month.Year, $month.Month) * [decimal]0.1666
Assert-Equal $report.registryUsd $registry 'Reserve the full calendar month of registry charges'
Assert-Equal $report.estimatedUsd ($registry + [decimal]1.169) 'Reserve is separate from estimated charges'
Assert-Equal $report.cutoffUsd 13 'Default reserve reduces the shutdown threshold'

$state.Power = 200
$report = & $runbook -AppResourceId $resource | ConvertFrom-Json
Assert-Equal $report.decision 'would-stop' 'Dry runs never change Azure'
Assert-Equal $state.Stops 0 'No stop below budget or in dry-run mode'

$result = & $runbook -AppResourceId $resource -BudgetUsd ($report.estimatedUsd + $report.reserveUsd) -Enforce $true
Assert-Equal ($result[0] | ConvertFrom-Json).decision 'stop' 'An estimate at the threshold trips the cutoff'
Assert-Equal $state.Stops 1 'A cutoff issues one stop request'

$state.Status = 'Stopped'
$report = & $runbook -AppResourceId $resource -Enforce $true | ConvertFrom-Json
Assert-Equal $report.decision 'already-stopped' 'A stopped app stays stopped'
Assert-Equal $state.Stops 1 'No duplicate stop for an already-stopped app'

$state.Status = 'Running'
$state.Interval = 'PT1M'
try {
    & $runbook -AppResourceId $resource -Enforce $true | Out-Null
    throw 'Expected the runbook to reject non-hourly data.'
} catch {
    if ($_.Exception.Message -notlike '*usable hourly data*') { throw }
}
Assert-Equal $state.Stops 1 'An invalid metrics response does not trigger a stop'

$state.Interval = 'PT1H'
$state.StopCode = 403
try {
    & $runbook -AppResourceId $resource -Enforce $true | Out-Null
    throw 'Expected a refused stop to fail the job.'
} catch {
    if ($_.Exception.Message -notlike '*refused to stop Roar (HTTP 403)*') { throw }
}
Write-Output 'Roar cost cutoff checks passed.'