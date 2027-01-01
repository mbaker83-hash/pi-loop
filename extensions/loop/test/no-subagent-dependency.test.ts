import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const LOOP_DIR = join(import.meta.dirname, '..')
const REPO_ROOT = join(LOOP_DIR, '..', '..')

function walkFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(path))
    else files.push(path)
  }
  return files
}

describe('no-subagent dependency guard', () => {
  it('extension source imports only host/builtin modules and never touches subagent tooling', () => {
    const sourceFiles = readdirSync(LOOP_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(LOOP_DIR, entry.name))

    assert.ok(sourceFiles.length >= 8, `expected the 8 loop modules, found ${sourceFiles.length}`)
    for (const file of sourceFiles) {
      const content = readFileSync(file, 'utf8')
      assert.ok(!/pi-subagents/i.test(content), `${file} must not reference pi-subagents`)
      assert.ok(!/subagent/i.test(content), `${file} must not call subagent tooling`)
      // No forbidden imports beyond host packages and node built-ins.
      for (const match of content.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? ''
        if (specifier.startsWith('./') || specifier.startsWith('../')) continue
        assert.ok(
          specifier.startsWith('node:') ||
            specifier === '@earendil-works/pi-coding-agent' ||
            specifier === '@earendil-works/pi-tui' ||
            specifier === '@earendil-works/pi-ai' ||
            specifier === 'typebox',
          `${file} imports disallowed module ${specifier}`,
        )
      }
    }
  })
})

describe('public-repo hygiene guard', () => {
  it('keeps local user paths and email addresses out of source, tests, docs and manifest', () => {
    // Generic local-path and email shapes only; no private identifiers are embedded here.
    const windowsUserPath = /[A-Za-z]:[\\/]Users[\\/]/i
    const posixHomePath = /\/home\/[A-Za-z0-9._-]+\//
    const macUserPath = /\/Users\/[A-Za-z0-9._-]+\//
    const emailAddress = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/

    const files = [
      ...walkFiles(LOOP_DIR),
      join(REPO_ROOT, 'README.md'),
      join(REPO_ROOT, 'CHANGELOG.md'),
      join(REPO_ROOT, 'PLAN.md'),
      join(REPO_ROOT, 'package.json'),
      join(REPO_ROOT, 'biome.json'),
      join(REPO_ROOT, '.gitignore'),
      join(REPO_ROOT, 'LICENSE'),
    ]
    assert.ok(files.length > 15, `expected source, tests and docs, found ${files.length}`)

    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      assert.ok(!windowsUserPath.test(content), `${file} contains a local Windows user path`)
      assert.ok(!posixHomePath.test(content), `${file} contains a local home directory path`)
      assert.ok(!macUserPath.test(content), `${file} contains a local macOS user path`)
      assert.ok(!emailAddress.test(content), `${file} contains an email address`)
    }
  })

  it('keeps package.json free of personal fields and excludes tests from the published package', () => {
    const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >
    assert.equal(packageJson.author, undefined, 'no personal author field in package.json')
    assert.equal(packageJson.homepage, undefined, 'no personal homepage field in package.json')
    assert.deepEqual(packageJson.repository, {
      type: 'git',
      url: 'git+https://github.com/mbaker83-hash/pi-loop.git',
    })
    const files = packageJson.files
    assert.ok(Array.isArray(files), 'package.json must declare an explicit files allowlist')
    for (const entry of files) {
      assert.equal(typeof entry, 'string')
      assert.ok(!/test|spec/i.test(entry), `npm files must not publish tests: ${entry}`)
      assert.notEqual(entry, 'extensions', 'narrow files to runtime modules, not the whole tree')
    }
    assert.ok(files.some((entry) => String(entry).startsWith('extensions/loop/')))
  })
})
