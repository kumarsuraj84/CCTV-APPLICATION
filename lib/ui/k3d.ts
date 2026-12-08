import type { CSSProperties } from 'react'

/**
 * Colour for a `k3d-chip` (see app/globals.css): the chip tints its text, border and background from one `--tone` colour.
 * Pass a theme token such as 'var(--success)' so the chip follows the colour theme and dark mode.
 */
export function toneStyle(tone?: string): CSSProperties | undefined {
  return tone ? ({ ['--tone' as string]: tone } as CSSProperties) : undefined
}
