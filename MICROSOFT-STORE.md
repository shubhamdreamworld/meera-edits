# Publishing Meera Edits to the Microsoft Store

## First: you probably don't need an EV certificate

Partner Center has several separate programs. The screen that asks you to
download a signable `.bin`, sign it with an **EV code signing certificate**,
and upload it back is the **Windows Hardware Developer Program** — that is for
signing *drivers*, not apps. You do not need it to publish Meera Edits.

For Store apps, **Microsoft signs the package for you** during certification.
Do not buy a $300–600 EV certificate for this.

Make sure you are in: **Partner Center → Windows & Xbox → Apps**
(not "Windows Hardware" / "Drivers").

## Bonus: this also fixes the SmartScreen warning

Apps installed from the Microsoft Store are signed by Microsoft and trusted, so
the "Windows protected your PC / Unknown publisher" warning users currently see
does not appear for Store installs. Publishing to the Store is the cheapest way
to solve that problem.

## Two submission routes

| Route | Certificate needed | Notes |
|-------|-------------------|-------|
| **MSIX/APPX package** (recommended) | **None** — Microsoft signs it | Requires packaging the app as MSIX. Best Store integration, auto-updates. |
| **EXE/MSI installer** | Generally **yes**, your own signed installer | Microsoft distributes your installer as-is, so it must already be signed by a trusted CA. |

Since avoiding certificate cost is the goal, use the **MSIX route**.

## Step-by-step (MSIX route)

### 1. Create a developer account
Go to <https://partner.microsoft.com/dashboard> and register under
**Windows & Xbox**. There is a small one-time registration fee (historically
about $19 for an individual account, $99 for a company — check current pricing,
Microsoft has changed and sometimes waived it). An **individual** account is
fine for this app.

### 2. Reserve the app name
In Partner Center: **Apps and games → New product → MSIX or PWA app**, then
reserve the name **Meera Edits**.

### 3. Copy your package identity values
After reserving the name, open the app → **Product Identity**. Copy these three
values exactly:

- **Package/Identity/Name** — looks like `12345Publisher.MeeraEdits`
- **Package/Identity/Publisher** — looks like `CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX`
- **Package/Properties/PublisherDisplayName** — your publisher display name

### 4. Add the APPX build target
In `package.json`, add `"appx"` to the Windows targets and add an `appx` block
with the values from step 3:

```jsonc
"win": {
  "target": ["nsis", "appx"]
},
"appx": {
  "identityName": "12345Publisher.MeeraEdits",              // step 3
  "publisher": "CN=XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX",   // step 3
  "publisherDisplayName": "Shubham Dreamworld",             // step 3
  "applicationId": "MeeraEdits",
  "displayName": "Meera Edits",
  "backgroundColor": "#05050a",
  "languages": ["en-US"]
}
```

Then build:

```powershell
npm.cmd run dist
```

Building APPX requires the **Windows 10/11 SDK** (for `makeappx.exe`). If the
build complains it is missing, install the SDK from
<https://developer.microsoft.com/windows/downloads/windows-sdk/>.

The obfuscation step in `scripts/build-protected.cjs` applies to the APPX build
too, so the Store package is protected the same way the installer is.

### 5. Upload and submit
In Partner Center, create a submission, upload the generated `.appx`/`.msix`
from `dist\