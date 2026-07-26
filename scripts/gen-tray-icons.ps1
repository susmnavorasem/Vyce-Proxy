# Regenerates the 5 PNG tray icons at electron/tray-icons/*.png
# Powershell 5.1+ on Windows. Icons: 16x16 PNG, 3 vertical bars, state-tinted.
# Output is consumed at build-time and inlined as base64 in electron/tray.ts.
Add-Type -AssemblyName System.Drawing
$colors = @{
  idle    = '#7a7a7a'
  running = '#5cb87a'
  cooling = '#f59e0b'
  error   = '#cc4444'
  paused  = '#9aa0a6'
}
$out = "$PSScriptRoot\..\electron\tray-icons"
if (-not (Test-Path $out)) { New-Item -ItemType Directory -Path $out -Force | Out-Null }
foreach ($name in $colors.Keys) {
  $hex = $colors[$name].TrimStart('#')
  $r = [Convert]::ToInt32($hex.Substring(0,2),16)
  $g = [Convert]::ToInt32($hex.Substring(2,2),16)
  $b = [Convert]::ToInt32($hex.Substring(4,2),16)
  $bmp = New-Object System.Drawing.Bitmap 16,16
  $graphics = [System.Drawing.Graphics]::FromImage($bmp)
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,$r,$g,$b))
  $graphics.FillRectangle($brush, 2, 2, 2, 12)
  $graphics.FillRectangle($brush, 5, 4, 2, 8)
  $graphics.FillRectangle($brush, 8, 2, 2, 12)
  $graphics.Dispose(); $brush.Dispose()
  $bmp.Save((Join-Path $out "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ("wrote " + (Join-Path $out "$name.png"))
}