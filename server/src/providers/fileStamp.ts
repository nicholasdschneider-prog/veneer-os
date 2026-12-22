import fs from 'node:fs/promises';

/** Identity, size and modification time of a file, or `missing`. */
export async function fileStamp(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}
