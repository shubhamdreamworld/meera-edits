// Produces a protected Windows installer: the app's own JavaScript is
// obfuscated in place, electron-builder packages it (into an asar archive),
// then the original readable sources are restored. The working tree is left
// exactly as it was, even if the build fails or is interrupted.
//
// Obfuscation settings are deliberately conservative so ES modules,
// import.meta.url and dynamic import() keep working; verified by running the
// full render pipeline from an obfuscated copy.
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JO = require('javascript-obfuscator');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  { dir: path.join(ROOT, 'src'), exts: ['.js'] },
  { dir: path.join(ROOT, 'electron'), exts: ['.js', '.cjs'] }
];

const OBFUSCATE_OPTIONS = {
  compact: true,
  target: 'node',
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: true,
  stringArray: true,
  stringArrayThreshold: 0.75,
  stringArrayEncoding: ['base64'],
  splitStrings: true,
  splitStringsChunkLength: 8,
  simplify: true,
  numbersToExpressions: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  selfDefending: false,
  disableConsoleOutput: false
};

function listFiles(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => exts.includes(path.extname(name)))
    .map((name) => path.join(dir, name));
}

const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meera-src-backup-'));
let backedUp = false;

function backupAndObfuscate() {
  let count = 0;
  for (const target of TARGETS) {
    for (const file of listFiles(target.dir, target.exts)) {
      const rel = path.relative(ROOT, file);
      const backup = path.join(backupRoot, rel);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.copyFileSync(file, backup);

      let code = fs.readFileSync(file, 'utf8');
      // Preserve a shebang line the obfuscator would otherwise mishandle.
      let shebang = '';
      if (code.startsWith('#!')) {
        const nl = code.indexOf('\n');
        shebang = code.slice(0, nl + 1);
        code = code.slice(nl + 1);
      }
      const obfuscated = JO.obfuscate(code, OBFUSCATE_OPTIONS).getObfuscatedCode();
      fs.writeFileSync(file, shebang + obfuscated);
      count += 1;
    }
  }
  backedUp = true;
  console.log(`Obfuscated ${count} source files for packaging.`);
}

function restore() {
  if (!backedUp) return;
  for (const target of TARGETS) {
    for (const file of listFiles(target.dir, target.exts)) {
      const rel = path.relative(ROOT, file);
      const backup = path.join(backupRoot, rel);
      if (fs.existsSync(backup)) fs.copyFileSync(backup, file);
    }
  }
  fs.rmSync(backupRoot, { recursive: true, force: true });
  backedUp = false;
  console.log('Restored original readable sources.');
}

// Make sure sources are restored even on Ctrl+C.
process.on('SIGINT', () => { restore(); process.exit(1); });
process.on('SIGTERM', () => { restore(); process.exit(1); });

try {
  backupAndObfuscate();
  // Extra arguments are forwarded, so "build-protected.cjs --config
  // electron-builder.lite.json" builds the Lite installer from the same
  // obfuscated sources instead of a second, readable build.
  const extra = process.argv.slice(2).map((argument) => (/[\s"]/.test(argument) ? JSON.stringify(argument) : argument)).join(' ');
  execSync(`npx electron-builder --win nsis${extra ? ` ${extra}` : ''}`, { stdio: 'inherit', cwd: ROOT });
} finally {
  restore();
}
