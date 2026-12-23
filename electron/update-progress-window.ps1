param(
    [Parameter(Mandatory = $true)][string]$LogPath,
    [Parameter(Mandatory = $true)][string]$ProgressPath,
    [string]$IconPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Actualización de AMGC'
$form.ClientSize = New-Object System.Drawing.Size(460, 340)
$form.MinimumSize = New-Object System.Drawing.Size(476, 379)
$form.MaximumSize = New-Object System.Drawing.Size(476, 379)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.BackColor = [System.Drawing.Color]::FromArgb(5, 5, 5)
$form.ForeColor = [System.Drawing.Color]::FromArgb(235, 235, 235)
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)

$icon = $null
$logo = New-Object System.Windows.Forms.PictureBox
$logo.Location = New-Object System.Drawing.Point(18, 17)
$logo.Size = New-Object System.Drawing.Size(42, 42)
$logo.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
if ($IconPath -and (Test-Path -LiteralPath $IconPath -PathType Leaf)) {
    $icon = [System.Drawing.Icon]::new($IconPath)
    $logo.Image = $icon.ToBitmap()
}
$form.Controls.Add($logo)

$title = New-Object System.Windows.Forms.Label
$title.Text = 'Actualización de AMGC'
$title.Location = New-Object System.Drawing.Point(70, 18)
$title.Size = New-Object System.Drawing.Size(365, 22)
$title.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 10)
$form.Controls.Add($title)

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Text = 'Preparando la instalación...'
$statusLabel.Location = New-Object System.Drawing.Point(71, 42)
$statusLabel.Size = New-Object System.Drawing.Size(365, 20)
$statusLabel.ForeColor = [System.Drawing.Color]::FromArgb(175, 175, 175)
$form.Controls.Add($statusLabel)

$progressTrack = New-Object System.Windows.Forms.Panel
$progressTrack.Location = New-Object System.Drawing.Point(70, 72)
$progressTrack.Size = New-Object System.Drawing.Size(333, 8)
$progressTrack.BackColor = [System.Drawing.Color]::FromArgb(37, 37, 37)
$form.Controls.Add($progressTrack)

$progressFill = New-Object System.Windows.Forms.Panel
$progressFill.Location = New-Object System.Drawing.Point(0, 0)
$progressFill.Size = New-Object System.Drawing.Size(0, 8)
$progressFill.BackColor = [System.Drawing.Color]::FromArgb(168, 85, 247)
$progressTrack.Controls.Add($progressFill)

$progressLabel = New-Object System.Windows.Forms.Label
$progressLabel.Text = '0%'
$progressLabel.Location = New-Object System.Drawing.Point(410, 67)
$progressLabel.Size = New-Object System.Drawing.Size(35, 18)
$progressLabel.ForeColor = [System.Drawing.Color]::FromArgb(190, 190, 190)
$form.Controls.Add($progressLabel)

$logBox = New-Object System.Windows.Forms.RichTextBox
$logBox.Location = New-Object System.Drawing.Point(18, 92)
$logBox.Size = New-Object System.Drawing.Size(424, 230)
$logBox.ReadOnly = $true
$logBox.DetectUrls = $false
$logBox.WordWrap = $true
$logBox.ScrollBars = [System.Windows.Forms.RichTextBoxScrollBars]::Vertical
$logBox.BackColor = [System.Drawing.Color]::FromArgb(11, 11, 11)
$logBox.ForeColor = [System.Drawing.Color]::FromArgb(190, 190, 190)
$logBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$logBox.Font = New-Object System.Drawing.Font('Consolas', 8)
$form.Controls.Add($logBox)

$state = @{
    LastLineCount = 0
    FinishedAt = $null
}
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$timer.Add_Tick({
    if (Test-Path -LiteralPath $LogPath -PathType Leaf) {
        $lines = @(Get-Content -LiteralPath $LogPath -Encoding UTF8)
        if ($lines.Count -lt $state.LastLineCount) {
            $logBox.Clear()
            $state.LastLineCount = 0
        }
        if ($lines.Count -gt $state.LastLineCount) {
            $wasAtBottom = $logBox.SelectionStart -ge ($logBox.TextLength - 2)
            for ($index = $state.LastLineCount; $index -lt $lines.Count; $index += 1) {
                $logBox.AppendText("$($lines[$index])`r`n")
            }
            $state.LastLineCount = $lines.Count
            if ($wasAtBottom) {
                $logBox.SelectionStart = $logBox.TextLength
                $logBox.ScrollToCaret()
            }
        }
    }

    if (-not (Test-Path -LiteralPath $ProgressPath -PathType Leaf)) {
        return
    }
    try {
        $progressState = Get-Content -LiteralPath $ProgressPath -Raw | ConvertFrom-Json
    } catch {
        return
    }
    $percent = [Math]::Max(0, [Math]::Min(100, [int]$progressState.progress))
    $progressFill.Width = [int]($progressTrack.Width * $percent / 100)
    $progressLabel.Text = "$percent%"
    if ($progressState.status -eq 'error') {
        $statusLabel.Text = 'Falló la actualización. Consulta el registro.'
        $statusLabel.ForeColor = [System.Drawing.Color]::FromArgb(255, 110, 110)
        $progressFill.BackColor = [System.Drawing.Color]::FromArgb(220, 65, 65)
        $state.FinishedAt = $null
    } else {
        $statusLabel.Text = [string]$progressState.message
        $statusLabel.ForeColor = [System.Drawing.Color]::FromArgb(175, 175, 175)
        if ($progressState.status -eq 'complete') {
            if (-not $state.FinishedAt) {
                $state.FinishedAt = Get-Date
            } elseif (((Get-Date) - $state.FinishedAt).TotalSeconds -ge 12) {
                $form.Close()
            }
        }
    }
})
$form.Add_Shown({ $timer.Start() })
$form.Add_FormClosed({
    $timer.Stop()
    $timer.Dispose()
    if ($logo.Image) {
        $logo.Image.Dispose()
    }
    if ($icon) {
        $icon.Dispose()
    }
})
[void][System.Windows.Forms.Application]::Run($form)
