param(
    [string]$ConfigPath,
    [string]$ConfigJson
)

$ErrorActionPreference = 'Stop'
$config = $null
$installDirectory = $null
$backupDirectory = $null
$stageDirectory = $null
$failedDirectory = $null
$newProcess = $null
$replacementHealthy = $false
$logPath = $null
$progressPath = $null
$progressScriptPath = $null
$progressIconPath = $null
$progressReadyPath = $null
$progressPercent = 0

function Write-UpdateLog([string]$message) {
    if ($script:logPath) {
        Add-Content -LiteralPath $script:logPath -Value "$(Get-Date -Format 'dd/MM/yyyy HH:mm:ss') $message" -Encoding UTF8
    }
}

function Write-UpdateProgress([string]$status, [int]$progress, [string]$message) {
    $script:progressPercent = [Math]::Max(0, [Math]::Min(100, $progress))
    Write-UpdateLog $message
    if (-not $script:progressPath) {
        return
    }
    $progressFile = [ordered]@{
        status = $status
        progress = $script:progressPercent
        message = $message
    } | ConvertTo-Json -Compress
    $temporaryProgressPath = "$($script:progressPath).tmp"
    try {
        Set-Content -LiteralPath $temporaryProgressPath -Value $progressFile -Encoding UTF8
        Move-Item -LiteralPath $temporaryProgressPath -Destination $script:progressPath -Force
    } catch {
        Write-UpdateLog "No se pudo actualizar el indicador visual: $($_.Exception.Message)"
    }
}

function Start-UpdateProgressMonitor {
    if (-not $script:progressPath -or -not $script:progressScriptPath -or -not (Test-Path -LiteralPath $script:progressScriptPath -PathType Leaf)) {
        Write-UpdateLog 'No se encontró la ventana de progreso del helper.'
        throw 'No se encontró el monitor de progreso de la actualización.'
    }
    $arguments = "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($script:progressScriptPath)`" -LogPath `"$($script:logPath)`" -ProgressPath `"$($script:progressPath)`" -ReadyPath `"$($script:progressReadyPath)`" -IconPath `"$($script:progressIconPath)`""
    try {
        $monitorWorkingDirectory = Split-Path -Parent $script:progressScriptPath
        $monitorProcess = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WorkingDirectory $monitorWorkingDirectory -WindowStyle Hidden -PassThru -ErrorAction Stop
        $deadline = (Get-Date).AddSeconds(25)
        while (-not (Test-Path -LiteralPath $script:progressReadyPath -PathType Leaf)) {
            if (-not (Get-Process -Id $monitorProcess.Id -ErrorAction SilentlyContinue)) {
                throw 'La ventana de progreso se cerró antes de estar lista.'
            }
            if ((Get-Date) -ge $deadline) {
                throw 'La ventana de progreso no confirmó que se mostró.'
            }
            Start-Sleep -Milliseconds 150
        }
    } catch {
        Write-UpdateLog "No se pudo abrir la ventana de progreso: $($_.Exception.Message)"
        throw "No se pudo abrir la ventana de progreso: $($_.Exception.Message)"
    }
}

function Remove-GeneratedDirectory([string]$directory, [string]$expectedPrefix) {
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
        return
    }
    $fullPath = [IO.Path]::GetFullPath($directory).TrimEnd('\')
    $parentPath = [IO.Path]::GetFullPath((Split-Path -Parent $fullPath)).TrimEnd('\')
    $name = Split-Path -Leaf $fullPath
    $installParent = [IO.Path]::GetFullPath((Split-Path -Parent $script:installDirectory)).TrimEnd('\')
    if (($parentPath -ne $installParent) -or (-not $name.StartsWith($expectedPrefix, [StringComparison]::Ordinal))) {
        throw "Se rechazó eliminar una carpeta ajena al proceso de actualización: $fullPath"
    }
    Remove-Item -LiteralPath $fullPath -Recurse -Force
}

function Start-InstalledAMGC {
    $shell = New-Object -ComObject Shell.Application
    $shell.ShellExecute($exePath, '', $installDirectory, 'open', 1)
}

function Get-RunningInstalledAMGCProcesses {
    @(
        Get-CimInstance Win32_Process -Filter "Name = 'AMGC.exe'" -Property ProcessId, ExecutablePath |
            Where-Object { $_.ExecutablePath -ieq $exePath }
    )
}

function Wait-ForInstalledAMGCToClose([int]$timeoutSeconds = 180) {
    $deadline = (Get-Date).AddSeconds($timeoutSeconds)
    $closeRequests = @{}
    while ($true) {
        $runningProcesses = @(Get-RunningInstalledAMGCProcesses)
        if ($runningProcesses.Count -eq 0) {
            return
        }

        foreach ($runningProcess in $runningProcesses) {
            $processId = [int]$runningProcess.ProcessId
            if (-not $closeRequests.ContainsKey($processId)) {
                $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
                if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) {
                    [void]$process.CloseMainWindow()
                }
                $closeRequests[$processId] = $true
            }
        }
        if ((Get-Date) -ge $deadline) {
            throw 'AMGC no se cerró automáticamente y todavía mantiene archivos abiertos. Cierra AMGC e inténtalo de nuevo.'
        }
        Start-Sleep -Milliseconds 500
    }
}

try {
    if ($ConfigJson) {
        $config = $ConfigJson | ConvertFrom-Json
    } elseif ($ConfigPath) {
        $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    } else {
        throw 'Falta la configuración de la actualización.'
    }
    $installDirectory = [IO.Path]::GetFullPath([string]$config.installDirectory).TrimEnd('\')
    $archivePath = [IO.Path]::GetFullPath([string]$config.archivePath)
    $userDataDirectory = [IO.Path]::GetFullPath([string]$config.userDataDirectory)
    $logPath = Join-Path $userDataDirectory 'update-helper.log'
    $helperDirectory = Join-Path $userDataDirectory 'update-helper'
    $progressPath = Join-Path $helperDirectory 'progress.json'
    $progressScriptPath = Join-Path $helperDirectory 'update-progress-window.ps1'
    $progressIconPath = Join-Path $helperDirectory 'chaos.ico'
    $progressReadyPath = Join-Path $helperDirectory 'progress-window.ready'
    $exePath = Join-Path $installDirectory 'AMGC.exe'
    $appArchivePath = Join-Path $installDirectory 'resources\app.asar'
    $unpackedAppPath = Join-Path $installDirectory 'resources\app'

    $hasInstalledApp = (Test-Path -LiteralPath $appArchivePath -PathType Leaf) -or (Test-Path -LiteralPath $unpackedAppPath -PathType Container)
    if ((-not $installDirectory) -or ($installDirectory -eq [IO.Path]::GetPathRoot($installDirectory).TrimEnd('\')) -or (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) -or (-not $hasInstalledApp) -or (-not (Test-Path -LiteralPath $archivePath -PathType Leaf))) {
        throw 'La ubicación de instalación o el paquete descargado no es válido.'
    }
    if ($archivePath.StartsWith("$installDirectory\", [StringComparison]::OrdinalIgnoreCase)) {
        throw 'El paquete descargado no puede estar dentro de la carpeta de instalación.'
    }
    if ([string]$config.version -notmatch '^\d+\.\d+\.\d+(?:-?[a-zA-Z][a-zA-Z0-9]*(?:[.-][a-zA-Z0-9]+)*)?$') {
        throw 'La versión del paquete descargado no es válida.'
    }
    if ([string]$config.sha256 -notmatch '^[a-f0-9]{64}$') {
        throw 'La verificación del paquete descargado no es válida.'
    }

    $parentDirectory = Split-Path -Parent $installDirectory
    [Environment]::CurrentDirectory = $parentDirectory
    Set-Location -LiteralPath $parentDirectory

    Write-UpdateProgress 'installing' 5 "Preparando la actualización a la versión $($config.version)..."
    Start-UpdateProgressMonitor
    Write-UpdateProgress 'installing' 10 'Cerrando AMGC automáticamente para liberar los archivos...'
    Wait-ForInstalledAMGCToClose

    Write-UpdateProgress 'installing' 22 'Verificando la integridad del paquete descargado...'
    $archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($archiveHash -ne [string]$config.sha256) {
        throw 'La verificación del paquete descargado falló antes de instalar.'
    }

    $token = [guid]::NewGuid().ToString('N')
    $stageDirectory = Join-Path $parentDirectory ".AMGC-stage-$token"
    $backupDirectory = Join-Path $parentDirectory ".AMGC-backup-$token"
    $failedDirectory = Join-Path $parentDirectory ".AMGC-failed-$token"
    Write-UpdateProgress 'installing' 35 'Descomprimiendo la actualización. Puede tardar un par de minutos...'
    Expand-Archive -LiteralPath $archivePath -DestinationPath $stageDirectory

    Write-UpdateProgress 'installing' 55 'Validando los archivos de la nueva versión...'
    if ((-not (Test-Path -LiteralPath (Join-Path $stageDirectory 'AMGC.exe') -PathType Leaf)) -or (-not (Test-Path -LiteralPath (Join-Path $stageDirectory 'resources\app.asar') -PathType Leaf))) {
        throw 'El paquete no contiene la estructura esperada de AMGC.'
    }

    Write-UpdateProgress 'installing' 65 'Reemplazando los archivos de AMGC...'
    Move-Item -LiteralPath $installDirectory -Destination $backupDirectory
    Move-Item -LiteralPath $stageDirectory -Destination $installDirectory
    $stageDirectory = $null

    Write-UpdateProgress 'installing' 82 'Iniciando la nueva versión...'
    Start-InstalledAMGC
    $newProcess = $null
    $startedSuccessfully = $false
    for ($second = 0; $second -lt 30; $second += 1) {
        $newProcess = Get-CimInstance Win32_Process -Filter "Name = 'AMGC.exe'" -Property ProcessId, ExecutablePath |
            Where-Object { $_.ExecutablePath -ieq $exePath } |
            Select-Object -First 1
        if (-not $newProcess) {
            Start-Sleep -Seconds 1
            continue
        }
        if (-not (Get-Process -Id $newProcess.ProcessId -ErrorAction SilentlyContinue)) {
            break
        }
        $startedSuccessfully = $true
        Start-Sleep -Seconds 1
    }
    if (-not $startedSuccessfully -or -not (Get-Process -Id $newProcess.ProcessId -ErrorAction SilentlyContinue)) {
        throw 'AMGC se cerró durante la verificación inicial de la actualización.'
    }
    $replacementHealthy = $true

    try {
        Remove-GeneratedDirectory $backupDirectory ".AMGC-backup-$token"
        $backupDirectory = $null
    } catch {
        Write-UpdateLog "AMGC inició correctamente; no se pudo limpiar la copia anterior: $($_.Exception.Message)"
    }
    Remove-Item -LiteralPath $archivePath -Force
    if ($ConfigPath) {
        Remove-Item -LiteralPath $ConfigPath -Force
    }
    Write-UpdateProgress 'complete' 100 "Actualización a la versión $($config.version) completada."
} catch {
    Write-UpdateProgress 'error' $progressPercent "Falló la actualización: $($_.Exception.Message)"

    if ($replacementHealthy) {
        Write-UpdateLog 'La nueva versión arrancó; se conserva la instalación y los archivos de recuperación.'
        exit 0
    }
    if ($newProcess -and (Get-Process -Id $newProcess.ProcessId -ErrorAction SilentlyContinue)) {
        Stop-Process -Id $newProcess.ProcessId -Force -ErrorAction SilentlyContinue
    }
    if ($backupDirectory -and (Test-Path -LiteralPath $backupDirectory -PathType Container)) {
        if (Test-Path -LiteralPath $installDirectory -PathType Container) {
            $failedDirectory = Join-Path (Split-Path -Parent $installDirectory) ".AMGC-failed-$([guid]::NewGuid().ToString('N'))"
            Move-Item -LiteralPath $installDirectory -Destination $failedDirectory
        }
        Move-Item -LiteralPath $backupDirectory -Destination $installDirectory
        $backupDirectory = $null
        Write-UpdateLog 'Se restauró la versión anterior de AMGC.'
    }
    if ($failedDirectory -and (Test-Path -LiteralPath $failedDirectory -PathType Container)) {
        try {
            Remove-GeneratedDirectory $failedDirectory '.AMGC-failed-'
        } catch {
            Write-UpdateLog "No se pudo limpiar la carpeta fallida: $($_.Exception.Message)"
        }
    }
    if ($archivePath -and (Test-Path -LiteralPath $archivePath -PathType Leaf)) {
        try {
            Remove-Item -LiteralPath $archivePath -Force
        } catch {
            Write-UpdateLog "No se pudo limpiar el ZIP de actualización: $($_.Exception.Message)"
        }
    }
    if ($ConfigPath -and (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        Remove-Item -LiteralPath $ConfigPath -Force
    }
    $installedProcessesStillRunning = @()
    if ($installDirectory -and (Test-Path -LiteralPath (Join-Path $installDirectory 'AMGC.exe') -PathType Leaf)) {
        $installedProcessesStillRunning = @(Get-RunningInstalledAMGCProcesses)
    }
    if ($installedProcessesStillRunning.Count -eq 0 -and $installDirectory -and (Test-Path -LiteralPath (Join-Path $installDirectory 'AMGC.exe') -PathType Leaf)) {
        try {
            Start-InstalledAMGC
        } catch {
            Write-UpdateLog "No se pudo reabrir AMGC después de restaurar: $($_.Exception.Message)"
        }
    }
    exit 1
} finally {
    if ($stageDirectory) {
        try {
            Remove-GeneratedDirectory $stageDirectory '.AMGC-stage-'
        } catch {
            Write-UpdateLog "No se pudo limpiar la carpeta temporal: $($_.Exception.Message)"
        }
    }
}
