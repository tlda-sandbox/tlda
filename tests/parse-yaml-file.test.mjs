import test from 'node:test'
import assert from 'node:assert/strict'
import { parseYamlFileText } from '../shared/parse-yaml-file.mjs'

test('an unchanged text is parsed once, an edit counts at once, and a caller cannot change what the next one gets', () => {
  const first = parseYamlFileText('/a', 'x: {y: [1, 2]}\n')
  first.x.y.push(3)
  assert.deepEqual(parseYamlFileText('/a', 'x: {y: [1, 2]}\n'), { x: { y: [1, 2] } })
  assert.deepEqual(parseYamlFileText('/a', 'x: 2\n'), { x: 2 })
  assert.deepEqual(parseYamlFileText('/b', 'x: 3\n'), { x: 3 })
  assert.equal(parseYamlFileText('/empty', ''), null)
  assert.throws(() => parseYamlFileText('/a', 'x: [\n'))
  assert.deepEqual(parseYamlFileText('/a', 'x: 2\n'), { x: 2 }, 'a file that could not be read does not replace the last good one')
})
