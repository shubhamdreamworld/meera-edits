# Code signing the Windows installer

The installer currently ships **unsigned**, so Windows SmartScreen shows
"Windows protected your PC / Unknown publisher" on first run. This is expected
for any new app. To remove it you need a **code-signing certificate** from a
trusted Certificate Authority (CA). The build is already wired to sign
automatically once a certificate is available — no code change needed, just
environment variables.

## Which certificate

| Type | Cost (approx) | Effect on SmartScreen |
|------|---------------|-----------------------|
| **OV** (Organization Validation) | $200–400/yr | Shows publisher name; the warning fades as download reputation builds (days–weeks). |
| **EV** (Extended Validation) | $300–600/yr | **Instant trust — no warning at all** from the first download. Requires a hardware token or cloud HSM. |

CAs: DigiCert, Sectigo, SSL.com, GlobalSign. EV is the only option that removes
the warning immediately.

## Option A — OV certificate as a .pfx file

electron-builder signs automatically when these environment variables are set.
Nothing in `package.json` needs to change (`win.signAndEditExecutable` is
already `true`).

PowerShell:

```powershell
$env:CSC_LINK="C:\path\to\certificate.pfx"
$env:CSC_KEY_PASSWORD="your-pfx-password"
npm.cmd run dist
```

The protected build (`scripts/build-protected.cjs`) inherits these variables,
so the obfuscated, signed installer is produced in `dist\`.

## Option B — EV certificate (hardware token or cloud HSM)

EV private keys cannot be exported to a `.pfx`, so signing runs through the
token/HSM. Two common paths:

- **Azure Key Vault / SSL.com eSigner (cloud):** use electron-builder's
  `win.azureSignOptions` (Key Vault) or a `customSign` hook that calls the
  provider's signing tool.
- **USB hardware token (SafeNet):** sign after the build with the CA's
  `signtool`:

```powershell
signtool sign /tr http://timestamp.digicert.com /td sha256 /fd sha256 /a "dist\Meera Edits-<version>-Setup.exe"
```

Run this after `npm.cmd run dist:plain` (or after the protected build) and the
warning disappears for EV certs.

## Verify the signature

```powershell
signtool verify /pa /v "dist\Meera Edits-<version>-Setup.exe"
```

Or right-click the exe → Properties → **Digital Signatures** tab.

## Notes

- The app JavaScript is obfuscated for release builds. Obfuscated + unsigned
  binaries look more suspicious to SmartScreen and antivirus heuristics, so a
  signature matters more here. Once signed (especially EV), this is a non-issue.
- Keep the certificate/token password out of the repo. Use environment
  variables locally, or CI secrets if you ever automate signed builds.
- Never commit a `.pfx` file or its password.
