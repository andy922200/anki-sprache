const SCRIPT_URL = 'https://accounts.google.com/gsi/client'

type GoogleId = typeof google.accounts.id

// Shared so that revisiting the page mid-load does not add a second script tag.
let pending: Promise<GoogleId | null> | null = null

/** Loads Google Identity Services on demand; resolves null if it cannot be loaded. */
export function loadGoogleIdentity(): Promise<GoogleId | null> {
  const loaded = window.google?.accounts?.id
  if (loaded) return Promise.resolve(loaded)

  pending ??= new Promise((resolve) => {
    const script = document.createElement('script')
    const settle = () => {
      pending = null
      const googleId = window.google?.accounts?.id ?? null
      // A failed tag never fires again, so the next attempt needs a fresh one.
      if (!googleId) script.remove()
      resolve(googleId)
    }
    script.src = SCRIPT_URL
    script.async = true
    script.onload = settle
    script.onerror = settle
    document.head.append(script)
  })
  return pending
}
