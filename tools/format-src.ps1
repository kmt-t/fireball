# Fireball Source Code Formatter (PowerShell)
# Applies formatters (Ruff for Python, clang-format for C++) without calling LLMs.
[CmdletBinding()]
param(
    [Parameter(Position = 0, ValueFromRemainingArguments)]
    [string[]]$files = @(),
    [string]$group = "all",
    [string]$config = "spec-integrator.yaml",
    [switch]$h,
    [switch]$help
)

if ($h -or $help) {
    Write-Host @"
Fireball Source Code Formatter

Usage:
  powershell tools/format-src.ps1 [OPTIONS] [FILES...]

Options:
  -group <group> Source group to format: cpp, python, concepts, formal, pysim, all (default: all).
  -h, -help      Show this help message.
"@
    exit 0
}

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
Set-Location $repoRoot

$pyFiles = @()
$cppFiles = @()

if ($files.Count -gt 0) {
    foreach ($f in $files) {
        $ext = [System.IO.Path]::GetExtension($f).ToLowerInvariant()
        if ($ext -eq ".py") { $pyFiles += $f }
        elseif ($ext -in @(".hxx", ".cxx", ".c", ".h", ".cpp")) { $cppFiles += $f }
    }
} else {
    $grp = $group.ToLowerInvariant()
    if ($grp -eq "all" -or $grp -eq "cpp") {
        foreach ($d in @("inc", "src")) {
            if (Test-Path $d) {
                Get-ChildItem -Path $d -Include "*.hxx","*.cxx","*.c","*.h","*.cpp" -Recurse | ForEach-Object { $cppFiles += (Resolve-Path -Relative $_.FullName) }
            }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "concepts") {
        if (Test-Path "docs") {
            Get-ChildItem -Path "docs" -Filter "*_concept.py" -Recurse | ForEach-Object { $pyFiles += (Resolve-Path -Relative $_.FullName) }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "formal") {
        if (Test-Path "experiments/model_checking/models") {
            Get-ChildItem -Path "experiments/model_checking/models" -Filter "*_model.py" -Recurse | ForEach-Object { $pyFiles += (Resolve-Path -Relative $_.FullName) }
        }
    }
    if ($grp -eq "all" -or $grp -eq "python" -or $grp -eq "pysim") {
        if (Test-Path "experiments/pysim") {
            Get-ChildItem -Path "experiments/pysim" -Filter "*.py" -Recurse | ForEach-Object { $pyFiles += (Resolve-Path -Relative $_.FullName) }
        }
    }
}

$pyFiles = @($pyFiles | Select-Object -Unique)
$cppFiles = @($cppFiles | Select-Object -Unique)

if ($pyFiles.Count -gt 0) {
    & uv run --group shared ruff check --fix @pyFiles
    & uv run --group shared ruff format @pyFiles
}
if ($cppFiles.Count -gt 0 -and (Get-Command clang-format -ErrorAction SilentlyContinue)) {
    & clang-format -i @cppFiles
}
exit $LASTEXITCODE