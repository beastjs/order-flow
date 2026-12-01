import { useState } from 'octane'
import { convexErrorMessage } from './useConvex'

export function usePositionCloses<Row>(close: (row: Row) => Promise<string | null>, label: (row: Row) => string) {
  const [selection, setSelection] = useState<readonly Row[] | null>(null)
  const [busy, setBusy, getBusy] = useState<readonly Row[] | null>(null)
  const [result, setResult] = useState<{ closed: number; issues: { label: string; message: string }[] } | null>(null)

  return {
    selection,
    busy,
    result,
    review(rows: readonly Row[]) {
      if (!getBusy() && rows.length) setSelection([...rows])
    },
    cancel: () => setSelection(null),
    async confirm() {
      if (!selection || getBusy()) return
      setBusy(selection)
      setSelection(null)
      setResult(null)
      let closed = 0
      const issues: { label: string; message: string }[] = []
      try {
        for (const row of selection) {
          try {
            const message = await close(row)
            if (message) issues.push({ label: label(row), message })
            else closed++
          } catch (error) {
            issues.push({ label: label(row), message: convexErrorMessage(error) })
          }
        }
        setResult({ closed, issues })
      } finally {
        setBusy(null)
      }
    },
  }
}
