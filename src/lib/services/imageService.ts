/**
 * Pet image service for Gorgonetics.
 * Manages uploading, listing, and deleting pet screenshots.
 * Images are stored on the filesystem; metadata in the pet_images table.
 */

import type { PetImage } from '#lib/types/index.js';
import { isTauri } from '#lib/utils/environment.js';
import { getBasename, getExtension } from '#lib/utils/path.js';
import { now } from '#lib/utils/timestamp.js';
import { getDb, reorderRows } from './database.js';
import { openFileDialog } from './fileService.js';

const ALLOWED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'];
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB

function parseImage(row: Record<string, unknown>): PetImage {
  let tags: string[] = [];
  if (typeof row.tags === 'string') {
    try {
      tags = JSON.parse(row.tags);
    } catch {
      tags = [];
    }
  }
  return {
    ...(row as unknown as PetImage),
    tags,
  };
}

/**
 * Open a native file dialog to pick image files.
 */
export function pickImageFiles(): Promise<string[]> {
  return openFileDialog('Select Pet Images', 'Images', ALLOWED_EXTENSIONS, true);
}

/**
 * Upload an image for a pet. Copies the file to app data and inserts a DB record.
 */
export async function uploadImage(petId: number, sourcePath: string): Promise<PetImage> {
  const ext = getExtension(sourcePath);
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw new Error(`Unsupported image format: .${ext}`);
  }

  if (isTauri()) {
    const { readFile, writeFile, mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');

    // Read the source file (dialog-selected paths have temporary read access)
    const fileData = await readFile(sourcePath);
    if (fileData.byteLength > MAX_FILE_SIZE) {
      throw new Error(`Image too large (${Math.round(fileData.byteLength / 1024 / 1024)}MB). Maximum is 20MB.`);
    }

    // Create target directory using relative path + baseDir
    const relativeDir = `images/${petId}`;
    await mkdir(relativeDir, { baseDir: BaseDirectory.AppData, recursive: true });

    // Generate UUID filename and write using relative path + baseDir
    const uuid = crypto.randomUUID();
    const filename = `${uuid}.${ext}`;
    const relativePath = `${relativeDir}/${filename}`;
    await writeFile(relativePath, fileData, { baseDir: BaseDirectory.AppData });

    return insertImageRecord(petId, filename, getBasename(sourcePath));
  }

  throw new Error('Image upload not available outside Tauri');
}

/** Record an image already written to `images/{petId}/{filename}`, after the pet's others. */
async function insertImageRecord(petId: number, filename: string, originalName: string): Promise<PetImage> {
  const db = getDb();
  const ts = now();
  const [{ next: nextOrder }] = await db.select<{ next: number }[]>(
    'SELECT IFNULL(MAX(sort_order), -1) + 1 AS next FROM pet_images WHERE pet_id = $pet_id',
    { pet_id: petId },
  );
  const result = await db.execute(
    `INSERT INTO pet_images (pet_id, filename, original_name, caption, tags, created_at, sort_order)
       VALUES ($pet_id, $filename, $original_name, $caption, $tags, $created_at, $sort_order)`,
    {
      pet_id: petId,
      filename,
      original_name: originalName,
      caption: '',
      tags: '[]',
      created_at: ts,
      sort_order: nextOrder,
    },
  );

  return {
    id: result.lastInsertId,
    pet_id: petId,
    filename,
    original_name: originalName,
    caption: '',
    tags: [],
    created_at: ts,
    url: await getImageUrl(petId, filename),
  };
}

/**
 * Get all images for a pet, with resolved URLs.
 */
export async function getImagesForPet(petId: number): Promise<PetImage[]> {
  const db = getDb();
  const rows = await db.select<Record<string, unknown>[]>(
    'SELECT * FROM pet_images WHERE pet_id = $pet_id ORDER BY sort_order, created_at DESC',
    { pet_id: petId },
  );

  const images = rows.map(parseImage);

  if (isTauri()) {
    const urls = await Promise.all(images.map((img) => getImageUrl(img.pet_id, img.filename)));
    for (let i = 0; i < images.length; i++) {
      images[i].url = urls[i];
    }
  }

  return images;
}

// Asset-protocol URLs for `appDataDir/images/<petId>/<filename>` are stable
// for the lifetime of the app session, but resolving each one costs two
// Tauri IPC calls (appDataDir + join) plus a synchronous transform. Galleries
// re-derive these on every render, so we memoise.
//
// Cache entries are keyed by `petId/filename`. The cache is cleared on
// image deletion (deleteImage / deleteAllImagesForPet) so a re-uploaded
// image with the same name doesn't serve a stale URL.
const imageUrlCache = new Map<string, string>();
let cachedAppDataDir: Promise<string> | null = null;

function imageUrlCacheKey(petId: number, filename: string): string {
  return `${petId}/${filename}`;
}

function invalidateImageUrl(petId: number, filename: string): void {
  imageUrlCache.delete(imageUrlCacheKey(petId, filename));
}

function invalidateImageUrlsForPet(petId: number): void {
  const prefix = `${petId}/`;
  for (const key of imageUrlCache.keys()) {
    if (key.startsWith(prefix)) imageUrlCache.delete(key);
  }
}

/** Default resolver: hits Tauri APIs to compute the asset-protocol URL. */
async function tauriImageUrlResolver(petId: number, filename: string): Promise<string> {
  if (!cachedAppDataDir) {
    cachedAppDataDir = import('@tauri-apps/api/path').then(({ appDataDir }) => appDataDir());
  }
  const [{ join }, { convertFileSrc }, baseDir] = await Promise.all([
    import('@tauri-apps/api/path'),
    import('@tauri-apps/api/core'),
    cachedAppDataDir,
  ]);
  const fullPath = await join(baseDir, 'images', String(petId), filename);
  return convertFileSrc(fullPath);
}

// Indirect through an object so tests can swap in a stub resolver without
// having to mock the dynamic imports above.
export const _imageUrlInternals: {
  resolver: (petId: number, filename: string) => Promise<string>;
  cache: Map<string, string>;
} = { resolver: tauriImageUrlResolver, cache: imageUrlCache };

/**
 * Resolve a displayable URL for an image file.
 * Uses Tauri's asset protocol — no file reading or blob URLs needed.
 */
async function getImageUrl(petId: number, filename: string): Promise<string> {
  if (!isTauri()) return '';
  const key = imageUrlCacheKey(petId, filename);
  const cached = imageUrlCache.get(key);
  if (cached !== undefined) return cached;
  const url = await _imageUrlInternals.resolver(petId, filename);
  imageUrlCache.set(key, url);
  return url;
}

/**
 * Delete a single image (file + DB record).
 */
export async function deleteImage(imageId: number, petId: number, filename: string): Promise<void> {
  if (isTauri()) {
    try {
      const { remove, BaseDirectory } = await import('@tauri-apps/plugin-fs');
      await remove(`images/${petId}/${filename}`, { baseDir: BaseDirectory.AppData });
    } catch {
      // File may already be gone — still remove the DB record
    }
  }

  invalidateImageUrl(petId, filename);
  const db = getDb();
  await db.execute('DELETE FROM pet_images WHERE id = $id', { id: imageId });
}

/**
 * Delete all images for a pet (directory + DB records).
 * Call this BEFORE deleting the pet row.
 */
export async function deleteAllImagesForPet(petId: number): Promise<void> {
  if (isTauri()) {
    try {
      const { remove, BaseDirectory } = await import('@tauri-apps/plugin-fs');
      await remove(`images/${petId}`, { baseDir: BaseDirectory.AppData, recursive: true });
    } catch {
      // Directory may not exist
    }
  }

  invalidateImageUrlsForPet(petId);
  const db = getDb();
  await db.execute('DELETE FROM pet_images WHERE pet_id = $pet_id', { pet_id: petId });
}

export async function getTotalImageCount(): Promise<number> {
  const db = getDb();
  const rows = await db.select<{ cnt: number }[]>('SELECT COUNT(*) as cnt FROM pet_images');
  return rows[0]?.cnt ?? 0;
}

/**
 * Update sort_order for a list of images based on their position in the array.
 */
export function reorderImages(orderedIds: number[]): Promise<void> {
  return reorderRows('pet_images', orderedIds);
}

/**
 * Screenshot the game window straight into a pet's gallery (desktop only).
 * Returns the new image and the title of the window captured.
 */
export async function captureGameScreenshot(petId: number): Promise<{ image: PetImage; window: string }> {
  if (!isTauri()) throw new Error('Screenshots need the desktop app.');
  const { invoke } = await import('@tauri-apps/api/core');
  const shot = await invoke<{ filename: string; window: string }>('capture_game_window', { petId });
  const image = await insertImageRecord(petId, shot.filename, `Game screenshot ${new Date().toLocaleString()}`);
  return { image, window: shot.window };
}

/** Record an image a Rust command already wrote into the pet's image folder. */
export function addCapturedImage(petId: number, filename: string, originalName: string): Promise<PetImage> {
  return insertImageRecord(petId, filename, originalName);
}
