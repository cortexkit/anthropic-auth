import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { CLAUDE_MODEL_CAPABILITIES } from '../model-capabilities.ts'

const COLUMNS: Record<string, string> = {
  Biology: 'bio',
  Cybersecurity: 'cyber',
  Cryptanalysis: 'cryptanalysis',
  'Frontier model research': 'frontier_llm',
}

test('the refusal fallback page lists the same models as the capability table', async () => {
  const page = await readFile(
    new URL('../../../../docs/refusal-fallback.md', import.meta.url),
    'utf8',
  )
  const rows = page
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    )
  const start = rows.findIndex(([first]) => first === 'Requested model')
  const categories = rows[start]!.slice(1).map((title) => COLUMNS[title])
  const documented = rows
    .slice(start + 2)
    .flatMap(([models, ...cells]) =>
      models!
        .split(', ')
        .map((model) => [
          `Claude ${model}`,
          Object.fromEntries(
            cells.flatMap((cell, i) =>
              cell === 'none'
                ? []
                : [
                    [
                      categories[i],
                      cell.split(', then ').map((t) => `Claude ${t}`),
                    ],
                  ],
            ),
          ),
        ]),
    )

  const nameOf = (id: string) =>
    CLAUDE_MODEL_CAPABILITIES.find((model) => model.id === id)?.name ?? id
  const actual = CLAUDE_MODEL_CAPABILITIES.flatMap((model) =>
    model.refusalFallbacks?.length
      ? [
          [
            model.name,
            Object.fromEntries(
              model.refusalFallbacks.map(({ category, targets }) => [
                category,
                targets.map(nameOf),
              ]),
            ),
          ],
        ]
      : [],
  )
  expect(Object.fromEntries(documented)).toEqual(Object.fromEntries(actual))
})
