/**
 * FileFingerprintStore - recognises files that were moved before Git ever
 * knew about them (issue #47).
 *
 * THE PROBLEM
 * -----------
 * A student writes `templates/script.js` by hand, never commits it, and then
 * runs `mv templates/script.js static/` in the terminal. To CodeVibe this
 * looks like a brand-new file appearing on disk while it is closed - exactly
 * what an AI agent does - so every line was counted as AI.
 *
 * `findGitMoveSource` (issue #40) already handles moves of files that Git
 * has seen (committed or staged). It cannot help here: Git has no record of
 * an untracked file, so once the old path is gone there is nothing to compare
 * the new file against.
 *
 * THE FIX
 * -------
 * Keep our own short memory: for every file CodeVibe has seen, store a hash
 * (a fingerprint) of its content. When a new file appears, it is treated as
 * a move - and NOT as AI output - only if ALL of these are true:
 *
 *   1. We remember a file with the SAME NAME (e.g. `script.js`),
 *   2. whose content was EXACTLY the same (identical fingerprint),
 *   3. at a DIFFERENT path, and
 *   4. that old path NO LONGER EXISTS on disk.
 *
 * Why this keeps the integrity check honest:
 *   - Only content CodeVibe had already observed in the workspace can match,
 *     so a move never hides new code. Whatever wrote the original file (the
 *     student or an AI) was already attributed when it first appeared.
 *   - A copy (`cp`) keeps the old file, so rule 4 fails and the copy is still
 *     treated as a new file, just like before.
 *   - A move followed by edits changes the fingerprint, so rule 2 fails and
 *     the change is analysed normally.
 *   - Requiring the same name matches the rule already used for unstaged Git
 *     moves, so unrelated files that happen to be identical are not matched.
 *
 * The store only lives in memory. It is filled when files are opened, saved
 * or read by the tracker, and seeded at start-up from files CodeVibe already
 * tracks, so it also works after VS Code is restarted.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Upper bound on remembered files, so memory use stays small. */
export const DEFAULT_MAX_FINGERPRINTS = 5000;

/**
 * Fingerprint a file's text. A leading byte-order mark is removed because
 * VS Code strips it when it opens a document but `fs.readFile` keeps it;
 * without this, the same file read two different ways would not match.
 */
export function fingerprintText(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return createHash('sha256').update(withoutBom, 'utf8').digest('hex');
}

/** The name used for rule 1. Case is kept: `App.js` and `app.js` differ. */
function fileName(filePath: string): string {
  return path.basename(filePath);
}

export class FileFingerprintStore {
  /** path -> content fingerprint. Insertion order = oldest first. */
  private readonly byPath = new Map<string, string>();
  /** file name -> every remembered path with that name (fast lookup). */
  private readonly byName = new Map<string, Set<string>>();

  constructor(private readonly maxEntries: number = DEFAULT_MAX_FINGERPRINTS) {}

  get size(): number {
    return this.byPath.size;
  }

  /** Remember (or refresh) what a file currently contains. */
  remember(filePath: string, text: string): void {
    // Delete first so a refreshed file moves to the "newest" end.
    this.forget(filePath);
    this.byPath.set(filePath, fingerprintText(text));

    const name = fileName(filePath);
    let paths = this.byName.get(name);
    if (!paths) {
      paths = new Set();
      this.byName.set(name, paths);
    }
    paths.add(filePath);

    // Over the limit: drop the file we heard about least recently.
    while (this.byPath.size > this.maxEntries) {
      const oldest = this.byPath.keys().next().value as string;
      this.forget(oldest);
    }
  }

  /** Stop remembering a file (it was deleted or moved away). */
  forget(filePath: string): void {
    if (!this.byPath.delete(filePath)) {
      return;
    }
    const name = fileName(filePath);
    const paths = this.byName.get(name);
    paths?.delete(filePath);
    if (paths && paths.size === 0) {
      this.byName.delete(name);
    }
  }

  /**
   * If `newPath` holds exactly the content of a remembered file with the
   * same name whose old location has disappeared, return that old path.
   * Otherwise return null and normal AI detection carries on.
   *
   * `pathExists` is injectable for tests; it defaults to a real disk check.
   * `lstat` is used so a broken symlink still counts as "something is there".
   */
  findMoveSource(
    newPath: string,
    newText: string,
    pathExists: (p: string) => boolean = defaultPathExists,
  ): string | null {
    const candidates = this.byName.get(fileName(newPath));
    if (!candidates || candidates.size === 0) {
      return null; // Rule 1 failed: no remembered file with this name.
    }

    const newFingerprint = fingerprintText(newText);
    for (const oldPath of candidates) {
      if (oldPath === newPath) {
        continue; // Rule 3: same path is an edit, not a move.
      }
      if (this.byPath.get(oldPath) !== newFingerprint) {
        continue; // Rule 2: content differs, so this is not a pure move.
      }
      if (pathExists(oldPath)) {
        continue; // Rule 4: the original is still there, so this is a copy.
      }
      return oldPath;
    }
    return null;
  }
}

function defaultPathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    // Only "does not exist" means gone. Any other error (e.g. permission
    // denied) means we cannot be sure, so assume it exists and do not
    // suppress detection.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
