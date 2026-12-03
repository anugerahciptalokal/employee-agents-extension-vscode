import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionRoot, '../..');

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf, { level: 9 });
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function escapeXml(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const pkgPath = path.join(extensionRoot, 'package.json');
const distJsPath = path.join(extensionRoot, 'dist', 'extension.js');
const iconSvgPath = path.join(extensionRoot, 'media', 'icon.svg');
const iconDarkSvgPath = path.join(extensionRoot, 'media', 'icon-dark.svg');
const iconLightSvgPath = path.join(extensionRoot, 'media', 'icon-light.svg');
const iconDarkDotSvgPath = path.join(extensionRoot, 'media', 'icon-dark-dot.svg');
const iconLightDotSvgPath = path.join(extensionRoot, 'media', 'icon-light-dot.svg');
const iconPngPath = path.join(extensionRoot, 'media', 'icon.png');
const readmePath = path.join(extensionRoot, 'README.md');
const licensePath = path.join(extensionRoot, 'LICENSE');

if (!fs.existsSync(distJsPath)) {
  throw new Error('dist/extension.js not found. Run build.mjs first.');
}

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;

const vsixManifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}" />
    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>
    <Categories>${escapeXml((pkg.categories || []).join(','))}</Categories>
    <Tags>${escapeXml((pkg.keywords || []).join(','))}</Tags>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines?.vscode || '^1.85.0')}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="https://employee-agents.com/docs/ide" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="https://employee-agents.com/support" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="#0b141a" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="dark" />
    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
`;

const zipEntries = [
  { name: '[Content_Types].xml', data: contentTypesXml },
  { name: 'extension.vsixmanifest', data: vsixManifestXml },
  { name: 'extension/package.json', data: fs.readFileSync(pkgPath) },
  { name: 'extension/dist/extension.js', data: fs.readFileSync(distJsPath) },
  { name: 'extension/media/icon.svg', data: fs.readFileSync(iconSvgPath) },
  { name: 'extension/media/icon-dark.svg', data: fs.readFileSync(iconDarkSvgPath) },
  { name: 'extension/media/icon-light.svg', data: fs.readFileSync(iconLightSvgPath) },
  { name: 'extension/media/icon-dark-dot.svg', data: fs.readFileSync(iconDarkDotSvgPath) },
  { name: 'extension/media/icon-light-dot.svg', data: fs.readFileSync(iconLightDotSvgPath) },
  { name: 'extension/media/icon.png', data: fs.readFileSync(iconPngPath) },
  { name: 'extension/README.md', data: fs.readFileSync(readmePath) },
  { name: 'extension/LICENSE.txt', data: fs.readFileSync(licensePath) }
];

const zipBuf = createZipBuffer(zipEntries);

const distDir = path.join(extensionRoot, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const extOut = path.join(distDir, 'employee-agents-extension.vsix');
fs.writeFileSync(extOut, zipBuf);

const metaPayload =
  JSON.stringify(
    {
      version: pkg.version,
      vsixUrl: '/downloads/employee-agents-extension.vsix',
      releasedAt: new Date().toISOString()
    },
    null,
    2
  ) + '\n';

const metaOut = path.join(distDir, 'ide-extension-meta.json');
fs.writeFileSync(metaOut, metaPayload);

const extraOutDir = (process.env.VSIX_EXTRA_OUT_DIR || '').trim();
if (extraOutDir) {
  const resolvedExtra = path.resolve(extraOutDir);
  fs.mkdirSync(resolvedExtra, { recursive: true });
  fs.writeFileSync(path.join(resolvedExtra, 'employee-agents-extension.vsix'), zipBuf);
  fs.writeFileSync(path.join(resolvedExtra, 'ide-extension-meta.json'), metaPayload);
}

console.log(
  `[employee-agents-extension] Packaged VSIX (${(zipBuf.length / 1024).toFixed(1)} KB, v${pkg.version}) -> ${path.relative(extensionRoot, extOut)}`
);
