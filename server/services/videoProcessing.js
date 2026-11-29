const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const db = require('../db');

const FASTSTART_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov']);

function ensureFaststart(filePath) {
  if (!FASTSTART_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return Promise.resolve(false);
  const tempPath = `${filePath}.faststart.mp4`;
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-y', '-i', filePath, '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tempPath],
      (err) => {
        if (err) {
          fs.rm(tempPath, { force: true }, () => {});
          resolve(false);
          return;
        }
        fs.rename(tempPath, filePath, (renameErr) => resolve(!renameErr));
      }
    );
  });
}

async function processUpload(io, contentId, filePath) {
  try {
    await ensureFaststart(filePath);
  } finally {
    db.prepare("UPDATE content SET processing_status = 'ready' WHERE id = ?").run(contentId);
    io.of('/dashboard').to('org').emit('content:status', { id: contentId, status: 'ready' });
  }
}

module.exports = { processUpload, ensureFaststart };
