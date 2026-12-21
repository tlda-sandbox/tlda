import assert from 'node:assert/strict'
import test from 'node:test'
import { requestAgyMcp } from './mcp-client.mjs'

test('the stdio client calls ordinary login first and stops on an MCP login error', async () => {
  const calls = []
  const loginError = { isError: true }
  let rejectLogin = true
  const client = {
    async callTool(call) {
      calls.push(call)
      return call.name === 'login' && rejectLogin ? loginError : { content: [] }
    },
    async listTools() {
      calls.push('tools/list')
      return { tools: [] }
    },
  }
  const login = { name: 'login', arguments: {} }
  const request = { tool: 'inbox', args: { limit: 3 } }
  assert.equal(await requestAgyMcp(client, request), loginError)
  assert.deepEqual(calls.splice(0), [login])
  rejectLogin = false
  assert.deepEqual(await requestAgyMcp(client, request), { content: [] })
  assert.deepEqual(calls.splice(0), [login, { name: 'inbox', arguments: { limit: 3 } }])
  assert.deepEqual(await requestAgyMcp(client, { tool: 'login', args: {} }), { content: [] })
  assert.deepEqual(calls.splice(0), [login])
  assert.deepEqual(await requestAgyMcp(client, { args: {} }), { tools: [] })
  assert.deepEqual(calls, [login, 'tools/list'])
})
