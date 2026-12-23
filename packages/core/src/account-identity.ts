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

/**
 * Whether a saved id names `current`, for a record that is tied to no vault
 * credential or route. A saved person id fits every organization of that
 * person, so it names none of them while more than one is `present`.
 */
export function savedAccountIs(
  saved: string,
  current: string,
  present: Iterable<string | undefined>,
): boolean {
  if (!sameAccount(saved, current)) return false
  for (const other of present)
    if (
      other !== undefined &&
      sameAccount(saved, other) &&
      !sameAccount(current, other)
    )
      return false
  return true
}
