import { useEffect, useState } from 'react'

/** The current time, refreshed every `intervalMs` while `enabled` (a running timer). */
export function useNow(enabled = true, intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return undefined
    const tick = () => setNow(Date.now())
    const first = setTimeout(tick, 0) // catch up at once when the timer is switched on (the mount time may be old)
    const timer = setInterval(tick, intervalMs)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [enabled, intervalMs])
  return now
}
