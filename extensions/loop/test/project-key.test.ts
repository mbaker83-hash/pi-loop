import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { projectKey as leaseProjectKey } from '../lease.ts'
import { canonicalizeProjectKey } from '../project-key.ts'
import { projectKey as trustProjectKey } from '../trust.ts'

describe('canonical project key', () => {
  it('lowercases and resolves Windows paths case-insensitively on any host', () => {
    assert.equal(canonicalizeProjectKey('C:\\Proj\\Foo', 'win32'), 'c:\\proj\\foo')
    assert.equal(canonicalizeProjectKey('c:/proj/foo', 'win32'), 'c:\\proj\\foo')
    assert.equal(
      canonicalizeProjectKey('C:\\Proj\\Foo', 'win32'),
      canonicalizeProjectKey('c:/proj/foo', 'win32'),
    )
  })

  it('keeps POSIX paths case-sensitive and resolved', () => {
    assert.notEqual(
      canonicalizeProjectKey('/tmp/Proj', 'linux'),
      canonicalizeProjectKey('/tmp/proj', 'linux'),
    )
    assert.equal(canonicalizeProjectKey('/tmp/proj/./', 'linux'), '/tmp/proj')
  })

  it('is the same helper used by trust authorization and the ownership lease', () => {
    assert.equal(trustProjectKey('/tmp/Proj'), leaseProjectKey('/tmp/Proj'))
    assert.equal(trustProjectKey('/tmp/Proj'), canonicalizeProjectKey('/tmp/Proj'))
    assert.equal(leaseProjectKey('/tmp/Proj'), canonicalizeProjectKey('/tmp/Proj'))
  })
})
