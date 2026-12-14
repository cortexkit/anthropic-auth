export function personUuidOf(id: string): string {
  const separator = id.indexOf(':')
  return separator === -1 ? id : id.slice(0, separator)
}

export type ClaudeOAuthIdentity = {
  accountUuid: string
  organizationUuid?: string
}

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function normalizedClaudeUuid(value: unknown): string | undefined {
  return typeof value === 'string' && uuidPattern.test(value)
    ? value.toLowerCase()
    : undefined
}

export function readClaudeOAuthIdentity(value: {
  account?: { uuid?: unknown } | null
  organization?: { uuid?: unknown } | null
}): ClaudeOAuthIdentity | undefined {
  const accountUuid = normalizedClaudeUuid(value.account?.uuid)
  if (!accountUuid) return undefined
  const organizationUuid = normalizedClaudeUuid(value.organization?.uuid)
  return { accountUuid, ...(organizationUuid && { organizationUuid }) }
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

/** A session can keep its prompt cache warm after an account identity changes, but only on the same login credential. */
export function cacheKeepAccountKeyMatches(
  saved: unknown,
  current: string | undefined,
): boolean {
  if (typeof saved !== 'string' || !saved || !current) return false
  if (saved === current) return true
  try {
    const a: unknown = JSON.parse(saved)
    const b: unknown = JSON.parse(current)
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false
    const [source, identity, credential, storage, row, epoch] = a
    const hasCredential =
      source === 'local' && a.length === 6
        ? typeof storage === 'string' &&
          typeof row === 'string' &&
          typeof epoch === 'number'
        : typeof credential === 'string' && credential !== ''
    return (
      hasCredential &&
      typeof identity === 'string' &&
      typeof b[1] === 'string' &&
      sameAccount(identity, b[1]) &&
      a.every((value, i) => i === 1 || value === b[i])
    )
  } catch {
    return false
  }
}
