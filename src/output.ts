// Decode, check and save generated images to a fresh folder the agent can copy from.
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageItem } from './client.js';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export type OutFormat = 'png' | 'jpeg' | 'webp';
export interface SavedImage { path: string; media_type: string; bytes: number }

const PREFIX = 'image-generation-';
/** Folders this process created, so cleanup still works where uids aren't available. */
const created = new Set<string>();
const EXT: Record<OutFormat, string> = { png: 'png', jpeg: 'jpg', webp: 'webp' };

export function sniff(buf: Buffer): OutFormat | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function formatOfMediaType(mt: string): OutFormat | null {
  const m = mt.trim().toLowerCase().replace(/^image\//, '');
  if (m === 'png') return 'png';
  if (m === 'jpeg' || m === 'jpg') return 'jpeg';
  if (m === 'webp') return 'webp';
  return null;
}

/** Strictly decode base64 (Buffer.from silently skips junk, so check the alphabet first). */
function decode(raw: string, n: number): Buffer {
  const s = raw.replace(/^\s*data:[^,]*,/i, '').replace(/\s+/g, '');
  if (s === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.replace(/=+$/, '').length % 4 === 1) {
    throw new Error(`Image ${n} is not valid base64.`);
  }
  const approx = Math.floor((s.length * 3) / 4);
  if (approx > MAX_IMAGE_BYTES + 3) throw new Error(`Image ${n} is too large (limit ${MAX_IMAGE_BYTES / 1024 / 1024} MB).`);
  return Buffer.from(s, 'base64');
}

function safeName(name?: string): string {
  const s = (name ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 60);
  return s || 'image';
}

export async function saveImages(
  items: ImageItem[],
  o: { name?: string; tmpDir?: string },
): Promise<{ dir: string; files: SavedImage[] }> {
  // Validate everything before touching the disk.
  const decoded = items.map((it, i) => {
    const n = i + 1;
    if (typeof it.b64_json !== 'string' || it.b64_json === '') throw new Error(`Image ${n} has no image data.`);
    const buf = decode(it.b64_json, n);
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`Image ${n} is too large (limit ${MAX_IMAGE_BYTES / 1024 / 1024} MB).`);
    const fmt = sniff(buf);
    if (!fmt) throw new Error(`Image ${n} is not an image (not a PNG, JPEG or WEBP file).`);
    if (it.media_type) {
      const declared = formatOfMediaType(it.media_type);
      if (declared !== fmt) throw new Error(`Image ${n} does not match its declared type ${it.media_type} (it is ${fmt}).`);
    }
    return { buf, fmt };
  });

  const dir = await mkdtemp(join(o.tmpDir ?? tmpdir(), PREFIX));
  try {
    await chmod(dir, 0o755);
    const base = safeName(o.name);
    const files: SavedImage[] = [];
    for (const [i, { buf, fmt }] of decoded.entries()) {
      const path = join(dir, `${base}-${i + 1}.${EXT[fmt]}`);
      await writeFile(path, buf, { flag: 'wx', mode: 0o644 });
      await chmod(path, 0o644);
      files.push({ path, media_type: `image/${fmt}`, bytes: buf.length });
    }
    created.add(dir);
    return { dir, files };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Remove image-generation-* folders whose mtime is older than maxAgeMs. Returns how many were removed.
 * Only real directories (not symlinks) owned by this process's uid are touched; where no uid is
 * available, only folders this process created. In a sticky /tmp no other user can swap an entry we own.
 */
export async function cleanOldOutputs(
  tmpDir: string,
  maxAgeMs: number,
  now: number = Date.now(),
  o: { uid?: number | null } = {},
): Promise<number> {
  const uid = o.uid !== undefined ? o.uid : (process.getuid?.() ?? null);
  let names: string[];
  try { names = await readdir(tmpDir); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    if (!n.startsWith(PREFIX)) continue;
    const p = join(tmpDir, n);
    try {
      const st = await lstat(p);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (uid !== null ? st.uid !== uid : !created.has(p)) continue;
      if (now - st.mtimeMs <= maxAgeMs) continue;
      await rm(p, { recursive: true, force: true });
      created.delete(p);
      removed++;
    } catch { /* ignore */ }
  }
  return removed;
}
