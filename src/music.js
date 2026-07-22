import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;

function cachePath() {
  return path.join(os.tmpdir(), 'meera-edits', 'music-cache', 'public-domain-ambient.mp3');
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'MeeraEdits/0.1' } });
  if (!response.ok) throw new Error(`Music catalogue request failed (${response.status}).`);
  return response.json();
}

// Uses Internet Archive's public metadata API and searches only records marked
// public domain. A network failure deliberately falls back to the app's local
// generated ambience, keeping exports usable offline.
export async function downloadPublicDomainAmbientMusic(onLog = () => {}) {
  const target = cachePath();
  try {
    const stat = await fs.stat(target);
    if (stat.size > 1024) return target;
  } catch {
    // Cache miss.
  }

  const query = 'mediatype:audio AND licenseurl:*publicdomain* AND (subject:ambient OR title:ambient OR subject:instrumental)';
  const searchUrl = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&fl[]=identifier,title&rows=12&output=json`;
  const search = await fetchJson(searchUrl);
  const documents = search?.response?.docs || [];
  for (const item of documents) {
    const identifier = String(item.identifier || '');
    if (!identifier) continue;
    try {
      const metadata = await fetchJson(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
      const file = (metadata.files || []).find((entry) => {
        const name = String(entry.name || '');
        const size = Number(entry.size || 0);
        return /\.(mp3|ogg|m4a)$/i.test(name) && size > 20_000 && size <= MAX_DOWNLOAD_BYTES;
      });
      if (!file) continue;
      const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(file.name)}`;
      const response = await fetch(url, { headers: { 'user-agent': 'MeeraEdits/0.1' } });
      if (!response.ok || !response.body) continue;
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length < 20_000 || data.length > MAX_DOWNLOAD_BYTES) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
      onLog(`Downloaded public-domain ambient music: ${item.title || identifier}.`);
      return target;
    } catch {
      // Try the next public-domain record.
    }
  }
  throw new Error('No downloadable public-domain ambient track was available.');
}
