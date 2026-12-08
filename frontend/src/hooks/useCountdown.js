import { useCallback, useEffect, useState } from 'react'

/** Counts down whole seconds from a value you set (used after a 429 `Retry-After`). */
export function useCountdown() {
  const [endsAt, setEndsAt] = useState(null)
  const [remaining, setRemaining] = useState(0)

  useEffect(() => {
    if (!endsAt) return undefined
    const tick = () => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000))
      setRemaining(left)
      if (left === 0) setEndsAt(null)
    }
    tick()
    const timer = setInterval(tick, 500)
    return () => clearInterval(timer)
  }, [endsAt])

  const start = useCallback((seconds) => setEndsAt(Date.now() + seconds * 1000), [])
  return { remaining, start, active: remaining > 0 }
}
