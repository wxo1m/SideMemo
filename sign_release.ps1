# SideMemo code signing script
# Signs SideMemo.exe and the installer with the self-signed "CN=SideMemo" certificate.
#
# - The .pfx password is never stored in this repository. It is read from the
#   SIDEMEMO_SIGN_PASSWORD environment variable, or asked for when the script runs.
# - The certificate is NOT added to the trusted root stores. A self-signed root
#   would let anyone holding the .pfx sign code this PC trusts completely.
#   Any SideMemo certificate left in the root stores by older versions is removed.
# - A certificate created with the old password that was published in this
#   repository is treated as leaked: it is untrusted, deleted, and replaced.
#
# Run as Administrator (LocalMachine stores). Use sign_and_trust.bat for automatic elevation.
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$certDir = Join-Path $root "certs"
if (-not (Test-Path $certDir)) { New-Item -ItemType Directory -Force -Path $certDir | Out-Null }
$pfx = Join-Path $certDir "SideMemo.pfx"
$cerPath = Join-Path $certDir "SideMemo.cer"
$X509 = [System.Security.Cryptography.X509Certificates.X509Certificate2]
$Flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::Exportable

function Get-SignPassword([string]$prompt) {
  if ($env:SIDEMEMO_SIGN_PASSWORD) {
    return (ConvertTo-SecureString $env:SIDEMEMO_SIGN_PASSWORD -AsPlainText -Force)
  }
  $p = Read-Host $prompt -AsSecureString
  if ($p.Length -lt 12) { throw "The password must be at least 12 characters." }
  return $p
}

function Remove-SideMemoTrust([string[]]$storeNames, [string]$onlyThumbprint) {
  foreach ($loc in @("CurrentUser", "LocalMachine")) {
    foreach ($storeName in $storeNames) {
      try {
        $store = [System.Security.Cryptography.X509Certificates.X509Store]::new($storeName, [System.Security.Cryptography.X509Certificates.StoreLocation]::$loc)
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $found = @($store.Certificates | Where-Object { $_.Subject -eq "CN=SideMemo" -and (-not $onlyThumbprint -or $_.Thumbprint -eq $onlyThumbprint) })
        foreach ($c in $found) { $store.Remove($c); "UNTRUST=" + $loc + "/" + $storeName + " " + $c.Thumbprint }
        $store.Close()
      } catch { "UNTRUST=" + $loc + "/" + $storeName + " FAIL: " + $_.Exception.Message }
    }
  }
}

# 1. A self-signed certificate must never be a trusted root.
Remove-SideMemoTrust @("Root") ""

# 2. Retire a certificate protected by the old, published password.
if (Test-Path $pfx) {
  $legacy = $null
  try { $legacy = $X509::new($pfx, "sidememo", $Flags) } catch { $legacy = $null }
  if ($legacy) {
    "CERT=LEAKED " + $legacy.Thumbprint + " (old published password) - removing"
    Remove-SideMemoTrust @("TrustedPublisher") $legacy.Thumbprint
    Remove-Item -LiteralPath $pfx -Force
    if (Test-Path $cerPath) { Remove-Item -LiteralPath $cerPath -Force }
  }
}

# 3. Load or create the signing certificate.
if (Test-Path $pfx) {
  $pw = Get-SignPassword "Signing certificate password"
  $cert = $X509::new($pfx, $pw, $Flags)
  "CERT=REUSED " + $cert.Thumbprint
} else {
  $pw = Get-SignPassword "New signing certificate password (12+ characters, keep it outside the repository)"
  $rsa = [System.Security.Cryptography.RSA]::Create(3072)
  $req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=SideMemo", $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
  $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
  $eku = [System.Security.Cryptography.OidCollection]::new()
  $eku.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3")) | Out-Null
  $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku, $false))
  $newCert = $req.CreateSelfSigned([System.DateTimeOffset]::Now.AddDays(-1), [System.DateTimeOffset]::Now.AddYears(3))
  [System.IO.File]::WriteAllBytes($pfx, $newCert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $pw))
  [System.IO.File]::WriteAllBytes($cerPath, $newCert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  $cert = $X509::new($pfx, $pw, $Flags)
  "CERT=CREATED " + $cert.Thumbprint
}

# 4. Only the signing user may read the private key file.
& icacls $pfx /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null
"PFX_ACL=" + $env:USERDOMAIN + "\" + $env:USERNAME + " only"

# 5. Sign. Without a trusted root, Windows reports these signatures as
#    "UnknownError" (untrusted root). That is expected for a self-signed
#    certificate; other PCs never trusted it anyway. A publicly trusted
#    code-signing certificate is the only way to get "Valid" everywhere.
$targets = @((Join-Path $root "dist\SideMemo\SideMemo.exe"), (Join-Path $root "installer\SideMemo-Setup.exe"))
foreach ($t in $targets) {
  if (Test-Path $t) {
    $r = Set-AuthenticodeSignature -Certificate $cert -FilePath $t -HashAlgorithm SHA256
    "SIGN=" + (Split-Path -Leaf $t) + " : " + $r.Status
  } else {
    "MISSING=" + $t
  }
}

"---VERIFY---"
foreach ($t in $targets) {
  if (Test-Path $t) {
    $s = Get-AuthenticodeSignature $t
    (Split-Path -Leaf $t) + " : " + $s.Status + " / " + $s.SignerCertificate.Subject + " / " + $s.SignerCertificate.Thumbprint
  }
}
"DONE"
