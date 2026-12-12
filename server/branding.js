// Home-screen disguise: dynamic manifest + icon presets (original artwork, not Apple's icons)
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { DIRS } from './config.js';
import { getSetting } from './db.js';

const bg = (a, b) => `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="512" height="512" fill="url(#g)"/>`;

export const ICONS = {
  stash: { label: 'Stash', svg: () => `<rect width="512" height="512" fill="#14161B"/><path d="M178 188 V170 a78 78 0 0 1 156 0 V188" fill="none" stroke="#FFFFFF" stroke-width="42"/><rect x="100" y="206" width="312" height="226" rx="58" fill="#FFFFFF"/>
    <g fill="#FF5A36" stroke="#FF5A36" stroke-width="10" stroke-linejoin="round"><circle cx="256" cy="286" r="31"/><path d="M204 390 L256 298 L308 390 Z"/><path d="M290 390 L336 328 L376 390 Z"/></g>` },
  flower: { label: 'Gallery', svg: () => `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eef3fb"/></linearGradient>
      <linearGradient id="h1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5ac8fa"/><stop offset="1" stop-color="#3478f6"/></linearGradient>
      <linearGradient id="h2" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7be495"/><stop offset="1" stop-color="#2fb86e"/></linearGradient>
      <radialGradient id="sun"><stop offset="0" stop-color="#ffd36b"/><stop offset="1" stop-color="#ff8a3d"/></radialGradient></defs>
    <rect width="512" height="512" fill="url(#sky)"/><circle cx="352" cy="170" r="70" fill="url(#sun)"/>
    <path d="M0 360 L150 230 L300 380 L512 250 V512 H0z" fill="url(#h1)" opacity=".9"/><path d="M0 420 Q170 300 300 400 T512 380 V512 H0z" fill="url(#h2)"/>` },
  calculator: { label: 'Calculator', svg: () => `${bg('#3a3a3c', '#1c1c1e')}
    ${[0, 1, 2].map((r) => [0, 1, 2].map((c) => `<circle cx="${150 + c * 106}" cy="${180 + r * 106}" r="40" fill="${c === 2 ? '#ff9f0a' : '#636366'}"/>`).join('')).join('')}
    <rect x="110" y="88" width="292" height="30" rx="15" fill="#8e8e93"/>` },
  notes: { label: 'Notes', svg: () => `<rect width="512" height="512" fill="#fff"/><rect width="512" height="130" fill="#ffd60a"/>
    ${[200, 260, 320, 380, 440].map((y) => `<rect x="60" y="${y}" width="392" height="6" fill="#d1d1d6"/>`).join('')}<circle cx="70" cy="65" r="9" fill="#fff" opacity=".7"/>` },
  weather: { label: 'Weather', svg: () => `${bg('#4a9df8', '#1e6fd9')}<circle cx="300" cy="200" r="90" fill="#ffd60a"/>
    <path d="M150 360a70 70 0 0 1 10-139 95 95 0 0 1 180 25 60 60 0 0 1 20 114z" fill="#fff"/>` },
  files: { label: 'Files', svg: () => `<rect width="512" height="512" fill="#fff"/><path d="M80 150h130l30 30h192v220a20 20 0 0 1-20 20H100a20 20 0 0 1-20-20z" fill="#1a8cff"/>
    <path d="M80 200h352v200a20 20 0 0 1-20 20H100a20 20 0 0 1-20-20z" fill="#4aa8ff"/>` },
  clock: { label: 'Clock', svg: () => `<rect width="512" height="512" fill="#000"/><circle cx="256" cy="256" r="190" fill="#fff"/>
    <rect x="248" y="120" width="16" height="140" rx="8" fill="#000"/><rect x="250" y="250" width="12" height="110" rx="6" fill="#000" transform="rotate(120 256 256)"/><circle cx="256" cy="256" r="12" fill="#ff9f0a"/>` },
  compass: { label: 'Compass', svg: () => `${bg('#2c2c2e', '#000')}<circle cx="256" cy="256" r="180" fill="none" stroke="#fff" stroke-width="10"/>
    <path d="M256 110l40 146h-80z" fill="#ff453a"/><path d="M256 402l-40-146h80z" fill="#fff"/>` },
  settings: { label: 'Utilities', svg: () => `${bg('#8e8e93', '#48484a')}<circle cx="256" cy="256" r="120" fill="none" stroke="#d1d1d6" stroke-width="44" stroke-dasharray="36 22"/><circle cx="256" cy="256" r="60" fill="#d1d1d6"/>` },
};

export async function iconPng(size, override) {
  const key = override || getSetting('app.icon');
  const custom = path.join(DIRS.branding, 'custom.png');
  if (key === 'custom' && fs.existsSync(custom)) {
    return sharp(custom).resize(size, size, { fit: 'cover' }).png().toBuffer();
  }
  const preset = (typeof key === 'string' && Object.hasOwn(ICONS, key) ? ICONS[key] : null) || ICONS.flower;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">${preset.svg()}</svg>`;
  return sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();
}

export function manifest() {
  const name = getSetting('app.name');
  return {
    name, short_name: name, start_url: '/', scope: '/', display: 'standalone', orientation: 'any',
    background_color: '#000000', theme_color: '#000000',
    icons: [
      { src: `/icon-192.png?v=${encodeURIComponent(getSetting('app.icon'))}`, sizes: '192x192', type: 'image/png' },
      { src: `/icon-512.png?v=${encodeURIComponent(getSetting('app.icon'))}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  };
}
