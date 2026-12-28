// Subtle monochrome PatchCage mark & wordmark matching native DeepSeek Harness chrome.

/** Geometric shield-cage emblem drawn strictly in currentColor. */
export function PatchCageMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 2.5L19.5 5.4V11.8C19.5 16.3 16.4 19.6 12 21.3C7.6 19.6 4.5 16.3 4.5 11.8V5.4L12 2.5Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <path
        d="M8.1 10.2H15.9M8.1 13.8H15.9M12 7.2V16.8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        opacity="0.72"
      />
      <circle cx="12" cy="12" r="1.9" fill="currentColor" />
    </svg>
  )
}

/** Clean typographic wordmark inheriting native DSH ink. */
export function PatchCageWordmark() {
  return (
    <span style={{
      fontSize: 16,
      fontWeight: 600,
      letterSpacing: '-0.02em',
      lineHeight: 1,
    }}>
      PatchCage
    </span>
  )
}
