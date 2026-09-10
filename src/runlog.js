import fs from 'node:fs';
import path from 'node:path';

// Per-run log file written next to the source footage. Every log line is
// appended synchronously so that if the app is killed mid-render (crash,
// power loss, force quit) the file still holds everything up to that moment.
// Logging must never break an edit: every operation is best-effort.

const LOG_FILE_NAME = 'meera-edits-log.txt';

// The most recently started run, so process-level crash handlers (which sit
// outside the job's own try/catch) can still record the failure.
let activeRunLog = null;

export function getActiveRunLog() {
  return activeRunLog;
}

function timestamp() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

export function createRunLog(inputPath, config = {}) {
  let target = null;
  try {
    const resolved = path.resolve(inputPath);
    // The input can be a folder of clips or a single file; log beside either.
    const stat = fs.existsSync(resolved) ? fs.statSync(resolved) : null;
    const dir = stat && stat.isFile() ? path.dirname(resolved) : resolved;
    // Never create a folder for a path the user mistyped: the run is about to
    // fail with a readable "no videos found", and an empty folder with a log
    // inside it is worse than no log. Fall through with target = null, which
    // makes logging a no-op; returning null here would crash every caller.
    target = fs.existsSync(dir) ? path.join(dir, LOG_FILE_NAME) : null;
  } catch {
    target = null;
  }

  const write = (line) => {
    if (!target) return;
    try {
      fs.appendFileSync(target, `${line}\n`, 'utf8');
    } catch {
      // A read-only or full disk must not stop the edit.
    }
  };

  if (target) {
    const header = [
      '',
      '='.repeat(72),
      `Meera Edits run started ${timestamp()}`,
      `Input:  ${config.input || inputPath}`,
      `Output: ${config.output || '(not set)'}`,
      `Mode:   ${config.performanceMode || 'balanced'} | duration: ${config.durationMode || 'full'} | music: ${config.musicMode || 'smart'}`,
      '='.repeat(72)
    ].join('\n');
    write(header);
  }

  const handle = {
    filePath: target,
    log(message) {
      write(String(message));
    },
    error(label, error) {
      const detail = error?.stack || error?.message || String(error || 'unknown error');
      write(`\n[${timestamp()}] ${label}\n${detail}\n`);
    },
    finish(status, detail = '') {
      write(`[${timestamp()}] Run ${status}${detail ? `: ${detail}` : ''}\n`);
    }
  };

  activeRunLog = handle;
  return handle;
}
