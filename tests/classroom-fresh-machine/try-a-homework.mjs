// The check a homework passes before a class gets it, on this machine: a good
// ZIP is ready, and one that looks for its data where R is, as one did in the
// fall, is not.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'

const API = 'http://127.0.0.1:7001/api/classroom'
const post = async (route, body, headers) => (await fetch(API + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json()
const { token } = await post('/courses', { id: 'orchard', title: 'Orchards', preferredName: 'Fern', instructorDisplayName: 'Fern', instructorUniversityLogin: 'fern' }, { authorization: 'Bearer made-up-operator' })
await post('/courses/orchard/assignments', { id: 'trees', title: 'Trees', dueAt: '2027-01-21T23:59:00-05:00' }, { 'x-tlda-student-token': token })
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-zip-')), tokenFile = path.join(dir, 'token')
fs.writeFileSync(tokenFile, token)

const besides = 'file.path(if (dir.exists("data")) "." else dirname(rstudioapi::documentPath()), "data/trees.csv")'
let wrong = 0
for (const [what, where, status] of [['good', besides, 0], ['looks where R is', '"data/trees.csv"', 1]]) {
  const zip = path.join(dir, `${status}.zip`)
  fs.writeFileSync(zip, zipSync({
    'trees/trees.qmd': strToU8(`---\ntitle: Trees\nformat: html\ntlda-classroom-server: "http://127.0.0.1:7001"\ntlda-classroom-assignment: "trees"\n---\n\n\`\`\`{r}\ntrees <- read.csv(${where})\nplot(trees$height)\nmean(trees$height)\n\`\`\`\n\n::: {#ans-trees .callout-answer}\n\n*(your answer here)*\n\n:::\n`),
    'trees/data/trees.csv': strToU8('height\n1\n2\n'),
  }))
  console.log(`== ${what}`)
  const ran = spawnSync(process.execPath, [fileURLToPath(new URL('../../cli/lib/classroom-try.mjs', import.meta.url)), zip, '--instructor-token-file', tokenFile], { stdio: 'inherit' })
  if (ran.status !== status) { wrong++; console.log(`This should have ended with ${status}, not ${ran.status}.`) }
}
process.exit(wrong ? 1 : 0)
