import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'

const remembered = new Map<string, unknown>()

/** useState that outlives its page, for a choice somebody expects to find
 *  again on coming back to it: which list was open, which title was picked.
 *  For the session only; a cold start begins afresh. */
export function useRememberedState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() =>
    remembered.has(key) ? (remembered.get(key) as T) : initial
  )
  useEffect(() => {
    remembered.set(key, value)
  }, [key, value])
  return [value, setValue]
}
