import { expect, test } from 'bun:test'
import { personUuidOf, sameAccount } from '../account-identity.ts'

const person = '11111111-1111-4111-8111-111111111111'
const otherPerson = '22222222-2222-4222-8222-222222222222'
const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const account = `${person}:${orgA}`

test('personUuidOf reads the prefix of a qualified identity without normalizing it', () => {
  expect(personUuidOf(person)).toBe(person)
  expect(personUuidOf(account)).toBe(person)
  expect(personUuidOf('')).toBe('')
  expect(personUuidOf('odd:two:colons')).toBe('odd')
  expect(personUuidOf(':no-person')).toBe('')
})

test('sameAccount accepts a missing organization but not a different person or organization', () => {
  for (const [a, b, same] of [
    [person, person, true],
    [account, account, true],
    [person, account, true],
    [account, person, true],
    [account, `${otherPerson}:${orgA}`, false],
    [account, `${person}:${orgB}`, false],
    ['', '', true],
    ['', account, false],
    ['odd:suffix:extra', 'odd:suffix', false],
    [`${person}:`, account, false],
  ] as const) {
    expect(sameAccount(a, b)).toBe(same)
  }
})
