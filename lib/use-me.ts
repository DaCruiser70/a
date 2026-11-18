'use client'

import { useEffect, useState } from 'react'

// The signed-in user's own name (GET /api/me: first name and full name only). `name` is the full name,
// for the headers and greetings that used it before.
export type Me = { name: string; firstName: string; fullName: string }
export type MePortal = { label: string; href: string }

// One request of each per page load, shared by every component that needs it
let mePromise: Promise<Me | null> | null = null
let portalsPromise: Promise<MePortal[] | null> | null = null

function loadMe(): Promise<Me | null> {
  if (!mePromise) {
    mePromise = fetch('/api/me', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() as Promise<{ firstName: string; fullName: string }> : null))
      .catch(() => null)
      .then(me => {
        if (!me) { mePromise = null; return null } // allow a retry on the next mount
        return { name: me.fullName, firstName: me.firstName, fullName: me.fullName }
      })
  }
  return mePromise
}

function loadPortals(): Promise<MePortal[] | null> {
  if (!portalsPromise) {
    portalsPromise = fetch('/api/me/portals', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() as Promise<{ portals: MePortal[] }> : null))
      .catch(() => null)
      .then(res => {
        if (!res) { portalsPromise = null; return null }
        return res.portals
      })
  }
  return portalsPromise
}

export function useMe(): { me: Me | null; loading: boolean } {
  const [me, setMe]           = useState<Me | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    loadMe().then(result => {
      if (cancelled) return
      setMe(result)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [])

  return { me, loading }
}

// The portals the user may open (the header's switcher)
export function usePortals(): MePortal[] | null {
  const [portals, setPortals] = useState<MePortal[] | null>(null)
  useEffect(() => {
    let cancelled = false
    loadPortals().then(result => { if (!cancelled) setPortals(result) })
    return () => { cancelled = true }
  }, [])
  return portals
}
