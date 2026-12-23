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

function Write-UpdateLog([string]$message) {
    if ($script:logPath) {
        Add-Content -LiteralPath $script:logPath -Value "$(Get-Date -Format o) $message"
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

function Get-ChildProcessIds([int]$parentId, [object[]]$processes) {
    foreach ($child in @($processes | Where-Object { $_.ParentProcessId -eq $parentId })) {
        if ([int]$child.ProcessId -ne $PID) {
            [int]$child.ProcessId
            Get-ChildProcessIds ([int]$child.ProcessId) $processes
        }
    }
}

function Start-InstalledAMGC {
    $shell = New-Object -ComObject Shell.Application
    $shell.ShellExecute($exePath, '', $installDirectory, 'open', 1)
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

    Write-UpdateLog "Esperando el cierre del proceso AMGC $($config.processId)."
    $processSnapshot = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId)
    $childProcessIds = @(Get-ChildProcessIds ([int]$config.processId) $processSnapshot)
    if (Get-Process -Id ([int]$config.processId) -ErrorAction SilentlyContinue) {
        Wait-Process -Id ([int]$config.processId) -Timeout 180 -ErrorAction Stop
    }
    foreach ($childProcessId in $childProcessIds) {
        if (Get-Process -Id $childProcessId -ErrorAction SilentlyContinue) {
            Wait-Process -Id $childProcessId -Timeout 180 -ErrorAction Stop
        }
    }

    $archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($archiveHash -ne [string]$config.sha256) {
        throw 'La verificación del paquete descargado falló antes de instalar.'
    }

    $parentDirectory = Split-Path -Parent $installDirectory
    $token = [guid]::NewGuid().ToString('N')
    $stageDirectory = Join-Path $parentDirectory ".AMGC-stage-$token"
    $backupDirectory = Join-Path $parentDirectory ".AMGC-backup-$token"
    $failedDirectory = Join-Path $parentDirectory ".AMGC-failed-$token"
    Expand-Archive -LiteralPath $archivePath -DestinationPath $stageDirectory

    if ((-not (Test-Path -LiteralPath (Join-Path $stageDirectory 'AMGC.exe') -PathType Leaf)) -or (-not (Test-Path -LiteralPath (Join-Path $stageDirectory 'resources\app.asar') -PathType Leaf))) {
        throw 'El paquete no contiene la estructura esperada de AMGC.'
    }

    Move-Item -LiteralPath $installDirectory -Destination $backupDirectory
    Move-Item -LiteralPath $stageDirectory -Destination $installDirectory
    $stageDirectory = $null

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
    Write-UpdateLog "Actualización a la versión $($config.version) completada."
} catch {
    Write-UpdateLog "Falló la actualización: $($_.Exception.Message)"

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
    if ($installDirectory -and (Test-Path -LiteralPath (Join-Path $installDirectory 'AMGC.exe') -PathType Leaf)) {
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
