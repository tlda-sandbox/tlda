import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const courseRoot = dir => existsSync(join(dir, '_quarto.yml'))
  && (existsSync(join(dir, 'bin', 'schedule.json')) || existsSync(join(dir, '_projects')))
