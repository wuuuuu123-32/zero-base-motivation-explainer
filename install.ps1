param(
    [string]$InstallDir = (Join-Path $HOME '.gemini\config\skills\zero-base-motivation-explainer')
)

$ErrorActionPreference = 'Stop'

$srcRoot = $PSScriptRoot
$dstRoot = $InstallDir
$dstExamples = Join-Path $dstRoot 'examples'
$dstScripts = Join-Path $dstRoot 'scripts'

$requiredScripts = @(
    'study-check.mjs',
    'study-check.test.mjs',
    'study-index.mjs',
    'study-index.test.mjs',
    'study-audit.mjs',
    'study-audit.test.mjs'
)

foreach ($name in $requiredScripts) {
    $srcPath = Join-Path $srcRoot "scripts\$name"
    if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) {
        throw "Missing required script: $srcPath"
    }
}

if (Test-Path -LiteralPath $dstScripts) {
    $item = Get-Item -LiteralPath $dstScripts -Force
    if ($item.LinkType) {
        throw "Refusing to install into symlink/junction scripts directory: $dstScripts -> $($item.Target)"
    }
}

New-Item -ItemType Directory -Force -Path $dstExamples | Out-Null
New-Item -ItemType Directory -Force -Path $dstScripts | Out-Null

Copy-Item -Force -LiteralPath (Join-Path $srcRoot 'SKILL.md') -Destination (Join-Path $dstRoot 'SKILL.md')
Get-ChildItem -LiteralPath (Join-Path $srcRoot 'examples') -File | ForEach-Object {
    Copy-Item -Force -LiteralPath $_.FullName -Destination (Join-Path $dstExamples $_.Name)
}

foreach ($name in $requiredScripts) {
    $srcPath = Join-Path $srcRoot "scripts\$name"
    $dstPath = Join-Path $dstScripts $name
    Copy-Item -Force -LiteralPath $srcPath -Destination $dstPath
    $srcHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $srcPath).Hash
    $dstHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dstPath).Hash
    if ($srcHash -ne $dstHash) {
        throw "Installed script SHA256 verification failed: $name"
    }
}

Write-Host "Installed zero-base-motivation-explainer to: $dstRoot" -ForegroundColor Green
Get-ChildItem -Recurse -File -LiteralPath $dstRoot | Select-Object FullName, Length | Format-Table -AutoSize
