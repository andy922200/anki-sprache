/** The browser's IANA timezone, or undefined when it cannot tell. */
export function browserTimezone(): string | undefined {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
}
