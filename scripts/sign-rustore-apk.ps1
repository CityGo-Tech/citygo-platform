#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$UnsignedApk,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedUnsignedSha256,
    [Parameter(Mandatory)][string]$BaselineApk,
    [Parameter(Mandatory)][string]$SdkRoot,
    [Parameter(Mandatory)][string]$SigningDirectory,
    [Parameter(Mandatory)][string]$OutputApk
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$docker = (Get-Command docker.exe -CommandType Application).Source
# Never send signing inputs to a remotely configured Docker context.
$engine = @('--host', 'npipe:////./pipe/dockerDesktopLinuxEngine')
$image = 'gradle@sha256:ec973fb6579488ecba8cd24f4728cd819eda45d6b26f7f44a81682e1c034898f'
$limits = @('run', '--pull=never', '--rm', '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256',
    '--user=1000:1000', '--memory=2g', '--cpus=2', '--tmpfs', '/tmp:rw,nosuid,nodev',
    '--env', 'HOME=/tmp', '--env', 'ANDROID_USER_HOME=/tmp/android')

function Mount([string]$Source, [string]$Destination, [switch]$Writable) {
    $resolved = (Resolve-Path -LiteralPath $Source).ProviderPath
    if ($resolved.Contains(',')) { throw "Docker mount paths cannot contain commas: $resolved" }
    $result = "type=bind,source=$resolved,target=$Destination"
    if (-not $Writable) { $result += ',readonly' }
    return $result
}

$config = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../apps/mobile/app.json') | ConvertFrom-Json).expo
if ($config.android.package -ne 'tech.citygo.platform' -or
    -not ($config.version -match '^\d+\.\d+\.\d+$') -or
    [int]$config.android.versionCode -le 0) { throw 'Invalid Android release configuration' }

$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputApk)
if ([IO.Path]::GetExtension($output) -ne '.apk') { throw 'OutputApk must end in .apk' }
$sidecar = "$output.sha256"
if ([IO.File]::Exists($output) -or [IO.File]::Exists($sidecar)) { throw 'Release output already exists' }
$root = [IO.Path]::GetDirectoryName($output)
[void][IO.Directory]::CreateDirectory($root)
# All scratch files live beside the requested output (same volume for publication).
$stage = Join-Path $root ('.rustore-sign-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
try {
    $sdk = Mount $SdkRoot /sdk
    $existing = Mount $BaselineApk /previous.apk
    $validator = Mount (Join-Path $PSScriptRoot 'verify-rustore-apk.sh') /verify.sh
    $unsigned = Mount $UnsignedApk /candidate.apk
    $scratch = Mount $stage /out -Writable
    $version = [string]$config.version
    $code = [string]$config.android.versionCode
    $expectedHash = $ExpectedUnsignedSha256.ToLowerInvariant()

    & $docker @engine @limits --mount $sdk --mount $existing --mount $validator --mount $unsigned --mount $scratch --entrypoint /bin/bash $image /verify.sh prepare $version $code $expectedHash
    if ($LASTEXITCODE -ne 0) { throw 'Unsigned build or baseline failed verification' }

    $signedPath = Join-Path $stage 'signed.apk'
    $key = Mount (Join-Path $SigningDirectory 'keystore/citygo-native-release-v1.p12') /signer.p12
    $passwordFile = Join-Path $SigningDirectory 'password.dpapi'
    $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($passwordFile))
    $bstr = [IntPtr]::Zero
    $previousEncoding = $OutputEncoding
    try {
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        $OutputEncoding = [Text.Encoding]::ASCII
        # The single password is read by apksigner from stdin. Only the isolated
        # signer receives the read-only PKCS12; no repository code runs here.
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) |
            & $docker @engine @limits -i --mount $sdk --mount $key --mount $scratch --entrypoint /sdk/build-tools/35.0.0/apksigner $image sign --ks /signer.p12 --ks-key-alias citygo-native-release-v1 --ks-pass stdin --v4-signing-enabled false --out /out/signed.apk /out/aligned.apk
        if ($LASTEXITCODE -ne 0) { throw 'Offline Android signing failed' }
    } finally {
        $OutputEncoding = $previousEncoding
        if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        $secure.Dispose()
    }

    $candidate = Mount $signedPath /candidate.apk
    & $docker @engine @limits --mount $sdk --mount $existing --mount $validator --mount $candidate --entrypoint /bin/bash $image /verify.sh verify $version $code
    if ($LASTEXITCODE -ne 0) { throw 'Signed update failed verification' }

    $sha = (Get-FileHash -LiteralPath $signedPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $tmpHash = Join-Path $stage 'artifact.sha256'
    [IO.File]::WriteAllText($tmpHash, "$sha  $([IO.Path]::GetFileName($output))`n", [Text.Encoding]::ASCII)
    # The APK appears last. If another publisher wins, only our own sidecar is rolled back.
    [IO.File]::Move($tmpHash, $sidecar)
    try {
        [IO.File]::Move($signedPath, $output)
    } catch {
        [IO.File]::Delete($sidecar)
        throw
    }
    Write-Output "Signed APK: $output"
    Write-Output "SHA-256: $sha"
} finally {
    # Never recursively remove a caller-provided directory.
    foreach ($name in @('aligned.apk', 'signed.apk', 'artifact.sha256')) {
        $temporary = Join-Path $stage $name
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
    [IO.Directory]::Delete($stage)
}
