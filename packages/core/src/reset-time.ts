const ZONELESS_DATE_TIME =
  /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/

export function parseQuotaResetTime(value: string): number {
  const reset = value.trim()
  // Quota reset timestamps omit the UTC offset on some responses; Date.parse
  // would otherwise interpret those date-times in the host's local zone.
  return Date.parse(ZONELESS_DATE_TIME.test(reset) ? `${reset}Z` : value)
}
