/**
 * Shared canonical project identity used for both the user-level
 * authorization record and the project ownership lease, so both always agree
 * on the same key (including differently-cased Windows paths).
 */

import { posix, win32 } from 'node:path'

/**
 * Canonical project key: resolved path, lowercased on case-insensitive
 * Windows. Accepts an explicit platform so Windows casing can be tested on any
 * host.
 */
export function canonicalizeProjectKey(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return win32.resolve(cwd).toLowerCase()
  return posix.resolve(cwd)
}
