#!/usr/bin/env node
// Call ordinary Tilda MCP through the SDK's stdio transport from an AGY workspace.
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { agyJoinSettings, readWorkspaceId } from './join.mjs'

const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tlda-agy')
const joinEntry = fileURLToPath(new URL('./join.mjs', import.meta.url))
const tailnetEntry = fileURLToPath(new URL('./tailnet-setup.sh', import.meta.url))

export async function requestAgyMcp(client, { tool, args }) {
  const login = await client.callTool({ name: 'login', arguments: tool === 'login' ? args : {} })
  if (login.isError || tool === 'login') return login
  if (!tool) return client.listTools()
  return client.callTool({ name: tool, arguments: args })
}

async function runClient(dir, request) {
  const { HOME, PATH, XDG_STATE_HOME, TS_AUTHKEY, TLDA_TAILSCALE_TAG } = process.env
  const { server, machine } = agyJoinSettings(process.env, readWorkspaceId(dir))
  // A resumed workspace can retain the enrolled node after its process exits.
  execFileSync('bash', [tailnetEntry], {
    env: {
      HOME, PATH,
      ...(XDG_STATE_HOME && { XDG_STATE_HOME }), ...(TS_AUTHKEY && { TS_AUTHKEY }),
      ...(TLDA_TAILSCALE_TAG && { TLDA_TAILSCALE_TAG }),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const proxy = 'http://127.0.0.1:1055'
  const bypass = 'localhost,127.0.0.1,[::1]'
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--use-env-proxy', joinEntry, dir],
    env: {
      TLDA_FLEET_SERVER: server, TLDA_CLOUD_MACHINE: machine,
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
      NO_PROXY: bypass, no_proxy: bypass,
    },
  })
  const client = new Client({ name: 'tlda-agy-stdio', version: '1' })
  try {
    await client.connect(transport)
    return await requestAgyMcp(client, request)
  } finally {
    await client.close()
  }
}

async function main([command, ...args]) {
  if (!(command === 'tools' && args.length === 0) && !(command === 'call' && args[0] && args.length <= 2)) {
    throw new Error('Usage: tlda-fleet tools | tlda-fleet call TOOL [JSON_ARGUMENTS]')
  }
  const input = JSON.parse(args[1] ?? '{}')
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('MCP tool arguments must be a JSON object')
  const result = await runClient(stateDir, { tool: args[0], args: input })
  console.log(JSON.stringify(result))
  if (result.isError) process.exitCode = 1
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`tlda AGY MCP: ${error.message}`)
    process.exitCode = 1
  }
}
