# SPDX-License-Identifier: Apache-2.0
# Launch only the bundled sample and check the ready title from the editor.
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    foreach ($line in (Get-Content -LiteralPath '.\SHA256SUMS')) {
        if ($line -notmatch '^([a-f0-9]{64})  ([a-zA-Z0-9_./-]+)$') { throw 'Invalid checksum record.' }
        $sha = $Matches[1]
        $path = $Matches[2]
        if ($path.StartsWith('/') -or $path.Contains('..')) { throw 'Unexpected archive path.' }
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash -ne $sha) { throw "Changed file: $path" }
    }
    $sample = Join-Path $PSScriptRoot 'Welcome\Hello.cradle'
    $result = & '.\cradle.exe' test $sample --json
    if ($LASTEXITCODE -ne 0 -or -not (($result -join ' ' | ConvertFrom-Json).ok)) {
        throw 'The bundled Cradle tests did not pass.'
    }
    $process = Start-Process -FilePath (Join-Path $PSScriptRoot 'Impulse.exe') -WorkingDirectory $PSScriptRoot -ArgumentList '.\Welcome\Hello.cradle' -PassThru
    $limit = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 200
        $process.Refresh()
        if ($process.HasExited) { throw 'Impulse exited before the editor was ready.' }
        if ($process.MainWindowTitle -like '*Hello.cradle*Impulse for Cradle*') { break }
        if ([DateTime]::UtcNow -gt $limit) { throw 'No editor ready signal. Inspect the open window and WebView2 installation.' }
    } while ($true)
    if (-not $process.CloseMainWindow() -or -not $process.WaitForExit(10000)) {
        throw 'Please check the open window. It was left running to preserve any edits.'
    }
    if ($process.ExitCode -ne 0) { throw "Impulse returned $($process.ExitCode)." }
    Write-Host 'Verified the extracted files, compiler, sample tests, editor startup, opened file and clean shutdown.'
} finally {
    Pop-Location
}
