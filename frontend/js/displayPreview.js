import { escapeHtml } from './utils.js';
import { icon } from './icons.js';

const TILE_RATIO = 16 / 9;

function imageRatio(preview) {
  const { width, height } = preview;
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? width / height : TILE_RATIO;
}

export function previewInnerHtml(preview) {
  if (preview?.type === 'image') {
    const src = escapeHtml(preview.url);
    const letterboxed = Math.abs(imageRatio(preview) - TILE_RATIO) > 0.02;
    const backdrop = letterboxed ? `<img class="preview-backdrop" src="${src}" alt="" />` : '';
    return `${backdrop}<img class="preview-img" src="${src}" alt="" />`;
  }
  if (preview?.type === 'idle') {
    return `<div class="preview-idle" aria-hidden="true"><span>${escapeHtml(preview.message)}</span></div>`;
  }
  if (preview?.type === 'site') {
    return `<div class="preview-site" aria-hidden="true">${icon('globe', 36)}<span class="preview-site-domain">${escapeHtml(preview.domain)}</span></div>`;
  }
  return '<img class="placeholder-logo" src="/logo.svg" alt="" />';
}
