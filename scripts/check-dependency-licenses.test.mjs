import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALLOWED_PROD_LICENSES,
  checkDependencyLicenses,
  isSpdxAllowed,
} from './check-dependency-licenses.mjs'

test('isSpdxAllowed handles single, OR, and AND compound expressions', () => {
  assert.equal(isSpdxAllowed('MIT', ALLOWED_PROD_LICENSES), true)
  assert.equal(isSpdxAllowed('(MPL-2.0 OR Apache-2.0)', ALLOWED_PROD_LICENSES), true)
  assert.equal(isSpdxAllowed('(Apache-2.0 AND BSD-3-Clause)', ALLOWED_PROD_LICENSES), true)
  assert.equal(isSpdxAllowed('(MIT AND GPL-3.0-only)', ALLOWED_PROD_LICENSES), false)
  assert.equal(isSpdxAllowed('GPL-3.0-or-later', ALLOWED_PROD_LICENSES), false)
  assert.equal(isSpdxAllowed('AGPL-3.0-only', ALLOWED_PROD_LICENSES), false)
  assert.equal(isSpdxAllowed('', ALLOWED_PROD_LICENSES), false)
})

test('repository lockfiles pass dependency license compatibility scan', () => {
  const report = checkDependencyLicenses()
  assert.equal(report.ok, true, `Unexpected license violations: ${JSON.stringify(report.violations, null, 2)}`)
  assert.ok(report.totalPackages > 100, 'expected to scan real lockfile packages')
  assert.ok(report.exceptionsUsed.some(e => e.package.startsWith('tldraw@')), 'expected tldraw exception to be reported')
})

test('counterfactual: copyleft or undocumented license fails the scan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lic-test-'))
  try {
    writeFileSync(join(dir, 'LICENSE'), 'MIT License\n', 'utf8')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test', license: 'MIT' }), 'utf8')
    writeFileSync(join(dir, 'README.md'), 'Uses tldraw license.\n', 'utf8')
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'test', version: '1.0.0' },
        'node_modules/good-pkg': { version: '1.0.0', license: 'MIT' },
        'node_modules/copyleft-pkg': { version: '2.0.0', license: 'GPL-3.0-only' },
        'node_modules/mystery-pkg': { version: '0.1.0' },
      },
    }), 'utf8')

    const report = checkDependencyLicenses(dir)
    assert.equal(report.ok, false)
    assert.equal(report.violations.length, 2)
    assert.ok(report.violations.some(v => v.package === 'copyleft-pkg@2.0.0'))
    assert.ok(report.violations.some(v => v.package === 'mystery-pkg@0.1.0'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
