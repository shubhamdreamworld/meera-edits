// Renders marketing assets: poster PNGs at exact social-media sizes and the
// documentation PDF. Run with the local Electron binary:
//   node_modules/electron/dist/electron.exe scripts/render-marketing.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const posterFile = path.join(root, 'marketing', 'posters', 'poster.html');
const docsFile = path.join(root, 'marketing', 'docs.html');
const outDir = path.join(root, 'marketing', 'posters');

const POSTERS = [
  { name: 'meera-edits-instagram-1080x1080.png', width: 1080, height: 1080, variant: '' },
  { name: 'meera-edits-story-1080x1920.png', width: 1080, height: 1920, variant: 'story' },
  { name: 'meera-edits-wide-1600x900.png', width: 1600, height: 900, variant: 'wide' },
  { name: 'meera-edits-thumbnail-1280x720.png', width: 1280, height: 720, variant: 'thumb' }
];

async function renderPosters() {
  const win = new BrowserWindow({
    width: 1080,
    height: 1080,
    show: false,
    frame: false,
    useContentSize: true,
    webPreferences: { offscreen: true }
  });
  await win.loadFile(posterFile);
  for (const spec of POSTERS) {
    win.setContentSize(spec.width, spec.height);
    await win.webContents.executeJavaScript(`document.body.className = ${JSON.stringify(spec.variant || '')}; true;`);
    await new Promise((resolve) => setTimeout(resolve, 900));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: spec.width, height: spec.height });
    fs.writeFileSync(path.join(outDir, spec.name), image.toPNG());
    console.log(`rendered ${spec.name} (${spec.width}x${spec.height})`);
  }

  if (fs.existsSync(docsFile)) {
    win.setContentSize(900, 1200);
    await win.loadFile(docsFile);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.55, bottom: 0.55, left: 0.55, right: 0.55 }
    });
    fs.writeFileSync(path.join(root, 'marketing', 'Meera-Edits-Documentation.pdf'), pdf);
    console.log('rendered Meera-Edits-Documentation.pdf');
  }
  win.destroy();
}

app.whenReady().then(async () => {
  try {
    await renderPosters();
  } catch (error) {
    console.error('render failed:', error);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
