param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^/subscriptions/[0-9a-f-]{36}/resourceGroups/[\w.()-]+/providers/Microsoft\.App/containerApps/[a-z0-9-]+$')]
    [string]$AppResourceId,

    [ValidateRange(0.01, 1000000)]
    [decimal]$BudgetUsd = 15,

    [ValidateRange(0, 1000000)]
    [decimal]$ReserveUsd = 2,

    [bool]$Enforce = $false
)

$ErrorActionPreference = 'Stop'
$appApiVersion = '2025-07-01'

function Read-ArmJson([string]$Path) {
    $response = Invoke-AzRestMethod -Path $Path -Method GET -DefaultProfile $context
    if ($response.StatusCode -ne 200) {
        throw "Azure read failed (HTTP $($response.StatusCode)): $Path"
    }
    return $response.Content | ConvertFrom-Json
}

function Measure-Metric($Result, [string]$Name, [string]$Aggregation) {
    $metric = @($Result.value | Where-Object { $_.name.value -eq $Name })
    if ($Result.interval -ne 'PT1H' -or $metric.Count -ne 1 -or
        ($metric[0].errorCode -and $metric[0].errorCode -ne 'Success') -or
        $null -eq $metric[0].timeseries) {
        throw "Azure did not return usable hourly data for $Name. No cutoff decision was made."
    }

    $sum = [decimal]0
    foreach ($series in $metric[0].timeseries) {
        foreach ($point in $series.data) {
            if ($null -ne $point.$Aggregation) {
                $value = [decimal]$point.$Aggregation
                if ($value -lt 0) { throw "Azure returned a negative sample for $Name." }
                $sum += $value
            }
        }
    }
    return $sum
}

Disable-AzContextAutosave -Scope Process | Out-Null
$subscriptionId = $AppResourceId.Split('/')[2]
$context = (Connect-AzAccount -Identity -Subscription $subscriptionId).Context
if (-not $context) { throw 'Could not authenticate the runbook managed identity.' }

$now = [DateTimeOffset]::UtcNow
$monthStart = [DateTimeOffset]::new($now.Year, $now.Month, 1, 0, 0, 0, [TimeSpan]::Zero)
$nextMonth = $monthStart.AddMonths(1)
$utcFormat = "yyyy-MM-dd'T'HH:mm:ss'Z'"
$culture = [cultureinfo]::InvariantCulture
$range = [uri]::EscapeDataString("$($monthStart.ToString($utcFormat, $culture))/$($now.ToString($utcFormat, $culture))")
$metrics = "$AppResourceId/providers/Microsoft.Insights/metrics?api-version=2023-10-01&metricnamespace=Microsoft.App%2Fcontainerapps&timespan=$range&interval=PT1H&AutoAdjustTimegrain=false"

$app = Read-ArmJson "${AppResourceId}?api-version=$appApiVersion"
$status = $app.properties.runningStatus
if ($status -notin 'Running', 'Stopped', 'Progressing') {
    throw "Unexpected Container App running status: $status"
}

$containers = @($app.properties.template.containers)
if ($containers.Count -ne 1 -or $containers[0].resources.cpu -ne 0.5 -or
    $containers[0].resources.memory -ne '1Gi' -or $app.properties.template.scale.maxReplicas -ne 1 -or
    $app.properties.workloadProfileName -notin $null, '', 'Consumption') {
    throw 'Roar capacity differs from the cutoff estimate (one 0.5 vCPU / 1 GiB Consumption replica). Review the model.'
}

$replicas = Read-ArmJson "$metrics&metricnames=Replicas&aggregation=Maximum"
$traffic = Read-ArmJson "$metrics&metricnames=Requests,TxBytes&aggregation=Total"
$replicaHours = Measure-Metric $replicas 'Replicas' 'maximum'
$requests = Measure-Metric $traffic 'Requests' 'total'
$outboundBytes = Measure-Metric $traffic 'TxBytes' 'total'
$computeUsd = $replicaHours * 3600 * ([decimal]0.5 * [decimal]0.000024 + [decimal]0.000003)
$requestsUsd = $requests * [decimal]0.0000004
$outboundUsd = $outboundBytes / 1000000000 * [decimal]0.087
$registryUsd = [decimal]($nextMonth - $monthStart).TotalDays * [decimal]0.1666
$estimatedUsd = $computeUsd + $requestsUsd + $outboundUsd + $registryUsd
$cutoffUsd = $BudgetUsd - $ReserveUsd

$decision = if ($estimatedUsd -lt $cutoffUsd) { 'below-limit' }
    elseif ($status -eq 'Stopped') { 'already-stopped' }
    elseif (-not $Enforce) { 'would-stop' }
    else { 'stop' }

[ordered]@{
    measuredAtUtc = $now.ToString('o')
    monthStartUtc = $monthStart.ToString('o')
    app = $AppResourceId
    replicaHours = $replicaHours
    requests = $requests
    outboundBytes = $outboundBytes
    computeUsd = [math]::Round($computeUsd, 6)
    requestsUsd = [math]::Round($requestsUsd, 6)
    outboundUsd = [math]::Round($outboundUsd, 6)
    registryUsd = [math]::Round($registryUsd, 6)
    reserveUsd = $ReserveUsd
    estimatedUsd = [math]::Round($estimatedUsd, 6)
    cutoffUsd = $cutoffUsd
    budgetUsd = $BudgetUsd
    appStatus = $status
    decision = $decision
} | ConvertTo-Json -Compress

if ($decision -eq 'stop') {
    $result = Invoke-AzRestMethod -Path "$AppResourceId/stop?api-version=$appApiVersion" -Method POST -DefaultProfile $context
    if ($result.StatusCode -notin 200, 202) {
        throw "Azure refused to stop Roar (HTTP $($result.StatusCode))."
    }
    Write-Output "Azure accepted the Roar stop request (HTTP $($result.StatusCode))."
}