# ==============================================================================
# 💜 LANZADOR COLAB CLI — Doom1-TAS-IA (Hans & ANI)
# ==============================================================================
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$colabExe = Get-Command colab -ErrorAction SilentlyContinue
if (-not $colabExe) {
    Write-Host "❌ No se encontró 'colab' en el PATH. Instálalo o revisa %USERPROFILE%\.local\bin\colab.exe" -ForegroundColor Red
    exit 1
}

Write-Host "💜 [ANI-COLAB] Lanzando Doom1-TAS-IA en una VM fresca de Google Colab..." -ForegroundColor Magenta
Write-Host "   (Si es tu primera vez en esta sesión, se abrirá Brave para autorizar OAuth)" -ForegroundColor DarkGray
& colab run ".\colab\run_colab_cli.py"
