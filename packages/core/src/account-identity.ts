export function personUuidOf(id: string): string {
  const separator = id.indexOf(':')
  return separator === -1 ? id : id.slice(0, separator)
}

/** A legacy person UUID can confirm a qualified account, but two organizations cannot confirm each other. */
export function sameAccount(a: string, b: string): boolean {
  const person = personUuidOf(a)
  return person === personUuidOf(b) && (a === person || b === person || a === b)
}
