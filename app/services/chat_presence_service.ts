const presenceTtlMs = 70_000
const lastSeenBySuid = new Map<string, number>()

// This in-memory map works for a single server instance; multiple instances would need Redis.
function removeExpired(now: number): void {
  for (const [suid, lastSeenMs] of lastSeenBySuid) {
    if (now - lastSeenMs > presenceTtlMs) lastSeenBySuid.delete(suid)
  }
}

export function pingPresence(suid: string): void {
  const now = Date.now()
  removeExpired(now)
  lastSeenBySuid.set(suid, now)
}

export function getOnlineSuids(): string[] {
  removeExpired(Date.now())
  return Array.from(lastSeenBySuid.keys())
}

export function removePresence(suid: string): void {
  lastSeenBySuid.delete(suid)
}
