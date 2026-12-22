# Fireball Source Code Quality Gate & Verification Runner (PowerShell)
# Runs static code checks, anti-sabotage rules, and tests without calling LLMs.
[CmdletBinding()]
param(
    [Parameter(Position = 0, ValueFromRemainingArguments)]
    [string[]]$files = @(),
    [string]$group = "all",
    [string]$config = "spec-integrator.yaml",
    [switch]$optimized,
    [switch]$h,
    [switch]$help
)

if ($h -or $help) {
    Write-Host @"
Fireball Source Code Quality Check

Usage:
  powershell tools/check-src.ps1 [OPTIONS] [FILES...]

Options:
  -group <group> Source group to verify: cpp, python, concepts, formal, pysim, all (default: all).
  -config <path> Path to configuration file (default: spec-integrator.yaml).
  -optimized    Compare valid PySIM/QA behavior under Python 0, -O, and -OO.
  -h, -help      Show this help message.
"@
    exit 0
}

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
Set-Location $repoRoot

$cmdArgs = @("run", "--system-certs", "--project", "tools/spec-integrator",
             "python", "-m", "spec_integrator.cli", "check-src",
             "--config", $config, "--group", $group)

if ($files.Count -gt 0) {
    $cmdArgs += $files
} else {
    $collected = @()
    $grp = $group.ToLowerInvariant()
    if ($grp -eq "all" -or $grp -eq "cpp") {
        foreach ($d in @("inc", "src", "experiments/pysim/native", "experiments/pysim/tier2_runtime/abi")) {
            if (Test-Path $d) {
                Get-ChildItem -Path $d -Include "*.hxx","*.cxx","*.c","*.h","*.cpp" -Recurse | ForEach-Object { $collected += (Resolve-Path -Relative $_.FullName) }
            }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "concepts") {
        if (Test-Path "docs") {
            Get-ChildItem -Path "docs" -Filter "*_concept.py" -Recurse | ForEach-Object { $collected += (Resolve-Path -Relative $_.FullName) }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "formal") {
        if (Test-Path "experiments/model_checking/models") {
            Get-ChildItem -Path "experiments/model_checking/models" -Filter "*_model.py" -Recurse | ForEach-Object { $collected += (Resolve-Path -Relative $_.FullName) }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "pysim") {
        if (Test-Path "experiments/pysim") {
            Get-ChildItem -Path "experiments/pysim" -Filter "*.py" -Recurse | ForEach-Object { $collected += (Resolve-Path -Relative $_.FullName) }
        }
    }
    $cmdArgs += ($collected | Select-Object -Unique)
}

& uv @cmdArgs
$sourceExit = $LASTEXITCODE
& (Join-Path $scriptDir "check-verification-matrix.ps1") -config $config
$matrixExit = $LASTEXITCODE
$formalExit = 0
if ($group.ToLowerInvariant() -in @("all", "python", "formal")) {
    & uv run --group shared python experiments/model_checking/runner.py
    $formalExit = $LASTEXITCODE
}
$complexityExit = 0
if ($group.ToLowerInvariant() -in @("all", "cpp")) {
    & uv run --group shared lizard -C 15 -L 100 -w -x "src/allocator/malloc.c" inc src experiments/pysim/native experiments/pysim/tier2_runtime/abi
    $complexityExit = $LASTEXITCODE
}
$ruffExit = 0
$grpLower = $group.ToLowerInvariant()
if ($grpLower -in @("all", "python", "concepts", "formal", "pysim")) {
    $ruffTargets = @()
    if ($grpLower -in @("all", "python", "concepts") -and (Test-Path "docs")) {
        $ruffTargets += (Get-ChildItem -Path "docs" -Filter "*_concept.py" -Recurse | ForEach-Object { Resolve-Path -Relative $_.FullName })
    }
    if ($grpLower -in @("all", "python", "formal") -and (Test-Path "experiments/model_checking/models")) {
        $ruffTargets += (Get-ChildItem -Path "experiments/model_checking/models" -Filter "*_model.py" -Recurse | ForEach-Object { Resolve-Path -Relative $_.FullName })
    }
    if ($grpLower -in @("all", "python", "pysim") -and (Test-Path "experiments/pysim")) {
        $ruffTargets += (Get-ChildItem -Path "experiments/pysim" -Filter "*.py" -Recurse | ForEach-Object { Resolve-Path -Relative $_.FullName })
    }
    if ($ruffTargets.Count -gt 0) {
        & uv run --group shared ruff check @($ruffTargets | Select-Object -Unique)
        $ruffExit = $LASTEXITCODE
    }
}
$sizeExit = 0
if ($group.ToLowerInvariant() -in @("all", "cpp")) {
    & uv run --group shared python tools/check_source_size.py
    $sizeExit = $LASTEXITCODE
}
$deadPathsExit = 0
if ($group.ToLowerInvariant() -in @("all", "pysim", "python")) {
    & uv run --group shared python tools/check_dead_paths.py
    $deadPathsExit = $LASTEXITCODE
}
$optimizedExit = 0
if ($optimized) {
    & uv run --group shared --group qa-shared --group qa-private python experiments/pysim/qa/run_all.py --optimized
    $optimizedExit = $LASTEXITCODE
}
if ($sourceExit -ne 0 -or $matrixExit -ne 0 -or $formalExit -ne 0 -or $complexityExit -ne 0 -or $ruffExit -ne 0 -or $sizeExit -ne 0 -or $deadPathsExit -ne 0 -or $optimizedExit -ne 0) { exit 1 }
exit 0
