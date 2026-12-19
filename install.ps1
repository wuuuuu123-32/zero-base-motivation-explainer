$ErrorActionPreference = 'Stop'

$srcRoot = $PSScriptRoot
$dstRoot = Join-Path $HOME '.gemini\config\skills\zero-base-motivation-explainer'
$dstExamples = Join-Path $dstRoot 'examples'

New-Item -ItemType Directory -Force -Path $dstExamples | Out-Null

Copy-Item -Force -Path (Join-Path $srcRoot 'SKILL.md') -Destination (Join-Path $dstRoot 'SKILL.md')
Copy-Item -Force -Path (Join-Path $srcRoot 'examples\*') -Destination $dstExamples

Write-Host "Installed zero-base-motivation-explainer to: $dstRoot" -ForegroundColor Green
Get-ChildItem -Recurse -File $dstRoot | Select-Object FullName, Length | Format-Table -AutoSize
