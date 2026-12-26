import { expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { formatLogLine } from '../logger.ts'

test('a log line names the home folder only as ~', () => {
  const home = homedir()
  const path = join(home, 'data', 'accounts.json')
  const line = formatLogLine('info', 'test', `read ${path}`, {
    path,
    nested: [{ [path]: `file ${path} is locked` }],
    other: `${home}-backup`,
  })
  expect(line).toContain('read ~')
  const payload = JSON.parse(line.slice(line.indexOf('{')))
  const shown = `~${path.slice(home.length)}`
  expect(payload).toEqual({
    path: shown,
    nested: [{ [shown]: `file ${shown} is locked` }],
    other: `${home}-backup`,
    pid: process.pid,
  })
})

test('a token in a log message is masked', () => {
  const line = formatLogLine('warn', '', 'sent Bearer abc.def-123 to the host')
  expect(line).not.toContain('abc.def-123')
  expect(line).toContain('to the host')
})
