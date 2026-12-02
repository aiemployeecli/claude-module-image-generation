import { mkdtemp, readdir, readFile, rm, stat, utimes, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_IMAGE_BYTES, cleanOldOutputs, saveImages, sniff } from '../src/output.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBPVP8 ')]);
const b64 = (b: Buffer) => b.toString('base64');

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(join(tmpdir(), 'output-test-')); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

describe('sniff', () => {
  it('recognises png, jpeg, webp and rejects others', () => {
    expect(sniff(PNG)).toBe('png');
    expect(sniff(JPG)).toBe('jpeg');
    expect(sniff(WEBP)).toBe('webp');
    expect(sniff(Buffer.from('<html></html>'))).toBeNull();
    expect(sniff(Buffer.alloc(0))).toBeNull();
  });
});

describe('saveImages', () => {
  it('writes named PNGs with open permissions', async () => {
    const { dir, files } = await saveImages([{ b64_json: b64(PNG), media_type: 'image/png' }, { b64_json: b64(PNG) }], { name: 'cover', tmpDir: tmp });
    expect(dir.startsWith(join(tmp, 'image-generation-'))).toBe(true);
    expect(files.map((f) => f.path)).toEqual([join(dir, 'cover-1.png'), join(dir, 'cover-2.png')]);
    expect(files[0]).toMatchObject({ media_type: 'image/png', bytes: PNG.length });
    expect((await stat(dir)).mode & 0o777).toBe(0o755);
    for (const f of files) {
      expect((await stat(f.path)).mode & 0o777).toBe(0o644);
      expect((await readFile(f.path)).equals(PNG)).toBe(true);
    }
  });

  it('applies modes regardless of umask', async () => {
    const old = process.umask(0o077);
    try {
      const { dir, files } = await saveImages([{ b64_json: b64(PNG) }], { tmpDir: tmp });
      expect((await stat(dir)).mode & 0o777).toBe(0o755);
      expect((await stat(files[0]!.path)).mode & 0o777).toBe(0o644);
    } finally { process.umask(old); }
  });

  it('defaults the name and maps jpeg to jpg, webp to webp', async () => {
    const { files } = await saveImages([{ b64_json: b64(JPG), media_type: 'image/jpeg' }, { b64_json: b64(WEBP) }], { tmpDir: tmp });
    expect(files.map((f) => f.path.split('/').pop())).toEqual(['image-1.jpg', 'image-2.webp']);
    expect(files[1]!.media_type).toBe('image/webp');
  });

  it('accepts a data URL prefix and whitespace in the base64', async () => {
    const s = 'data:image/png;base64,' + b64(PNG).replace(/(.{8})/g, '$1\n');
    const { files } = await saveImages([{ b64_json: s }], { tmpDir: tmp });
    expect((await readFile(files[0]!.path)).equals(PNG)).toBe(true);
  });

  it('keeps the name from escaping the folder', async () => {
    const { dir, files } = await saveImages([{ b64_json: b64(PNG) }], { name: '../../evil/x', tmpDir: tmp });
    expect(files[0]!.path.startsWith(dir + '/')).toBe(true);
    expect(files[0]!.path.slice(dir.length + 1)).not.toContain('/');
  });

  async function refuses(items: { b64_json?: string; media_type?: string }[], msg: RegExp) {
    await expect(saveImages(items, { tmpDir: tmp })).rejects.toThrow(msg);
    expect(await readdir(tmp)).toEqual([]);
  }

  it('refuses a missing image', () => refuses([{}], /no image data/));
  it('refuses invalid base64', () => refuses([{ b64_json: 'AAAA$$$%%%' }], /valid base64/));
  it('refuses junk mixed into otherwise valid base64', () => refuses([{ b64_json: b64(PNG) + '!!' }], /valid base64/));
  it('refuses an HTML page', () => refuses([{ b64_json: b64(Buffer.from('<html><body>hi</body></html>')) }], /not an image/));
  it('refuses a media_type mismatch', () => refuses([{ b64_json: b64(PNG), media_type: 'image/jpeg' }], /does not match/));
  it('removes the folder when a later image is bad', () => refuses([{ b64_json: b64(PNG) }, { b64_json: b64(Buffer.from('nope')) }], /not an image/));
  it('refuses an image over 20 MB', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
    await refuses([{ b64_json: b64(big) }], /too large/);
  });
});

describe('cleanOldOutputs', () => {
  it('removes only old image-generation folders', async () => {
    const old = new Date(Date.now() - 48 * 3600_000);
    for (const n of ['image-generation-x', 'image-generation-fresh', 'unrelated']) await mkdir(join(tmp, n));
    await utimes(join(tmp, 'image-generation-x'), old, old);
    await utimes(join(tmp, 'unrelated'), old, old);
    const n = await cleanOldOutputs(tmp, 24 * 3600_000);
    expect(n).toBe(1);
    expect((await readdir(tmp)).sort()).toEqual(['image-generation-fresh', 'unrelated']);
  });

  it('returns 0 when the directory is missing', async () => {
    expect(await cleanOldOutputs(join(tmp, 'nope'), 1000)).toBe(0);
  });
});
