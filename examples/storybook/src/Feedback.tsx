export function Alert({ tone, message, width = 320 }: { tone: 'info' | 'error'; message: string; width?: number | 'auto' }) {
  const palette = tone === 'info' ? { bg: '#eff6ff', fg: '#1e40af' } : { bg: '#fef2f2', fg: '#991b1b' };
  return (
    <div role="alert" style={{ background: palette.bg, color: palette.fg, padding: '10px 14px', borderRadius: 6, width, boxSizing: 'border-box' }}>
      {message}
    </div>
  );
}

/** An endless CSS animation: captures must still be stable. */
export function Spinner() {
  return (
    <>
      <style>{'@keyframes sw-spin { to { transform: rotate(360deg); } }'}</style>
      <div
        aria-label="Loading"
        style={{
          width: 28,
          height: 28,
          border: '3px solid #e2e2e2',
          borderTopColor: '#2563eb',
          borderRadius: '50%',
          animation: 'sw-spin 0.8s linear infinite',
        }}
      />
    </>
  );
}

/** Its story only exists in variant b, so it shows up as a new story. */
export function Badge({ label }: { label: string }) {
  return (
    <span style={{ background: '#9333ea', color: '#fff', borderRadius: 999, padding: '2px 10px', fontSize: 12 }}>
      {label}
    </span>
  );
}
