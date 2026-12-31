const fs = require('node:fs');
const path = require('node:path');
const ResEdit = require('resedit');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  // npm installs only the build machine's own copy of this library. On Linux or macOS, add it with:
  // npm install --no-save --force @koromix/koffi-win32-x64
  const reader = path.join(context.appOutDir, 'resources', 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64');
  if (!fs.existsSync(reader)) throw new Error(`[after-pack] Card reader library not found: ${reader}`);

  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const iconPath = path.resolve(__dirname, '..', 'assets', 'icon.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[after-pack] Expected executable not found: ${exePath}`);
  }
  if (!fs.existsSync(iconPath)) {
    throw new Error(`[after-pack] Expected icon not found: ${iconPath}`);
  }

  const data = fs.readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(data, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  // Embed multi-resolution MedInventory icon
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    iconFile.icons.map((item) => item.data)
  );

  // Update PE VersionInfo metadata
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length > 0) {
    const vi = viList[0];
    const version = context.packager.appInfo.version;
    const [major, minor, patch] = version.split('.').map(Number);
    vi.setFileVersion(major, minor, patch, 0, 1033);
    vi.setProductVersion(major, minor, patch, 0, 1033);
    vi.setStringValues(
      { lang: 1033, codepage: 1200 },
      {
        FileDescription: 'MedInventory — Clinical Drug Inventory & Chain of Custody',
        ProductName: 'MedInventory',
        CompanyName: 'Developed by Guru + C³',
        LegalCopyright: 'Copyright © 2026 Guru — MedInventory',
        OriginalFilename: 'MedInventory.exe',
        InternalName: 'MedInventory',
        FileVersion: `${version}.0`,
        ProductVersion: `${version}.0`,
      }
    );
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  fs.writeFileSync(exePath, outBuf);
  console.log(`[after-pack] Embedded MedInventory icon & PE metadata into ${path.basename(exePath)}`);
};
