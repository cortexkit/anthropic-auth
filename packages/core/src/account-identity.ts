export function personUuidOf(id: string): string {
  const separator = id.indexOf(':')
  return separator === -1 ? id : id.slice(0, separator)
}

/**
 * A bare person UUID (the legacy form) can confirm an account id that also names
 * an organization (`<account>:<organization>`), but two different organizations
 * never confirm each other.
 */
export function sameAccount(a: string, b: string): boolean {
  const person = personUuidOf(a)
  return person === personUuidOf(b) && (a === person || b === person || a === b)
}
