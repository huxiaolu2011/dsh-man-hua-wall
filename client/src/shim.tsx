// Portable replacement for the platform SafeAreaTopScrim.
export function SafeAreaTopScrim({ backgroundColor }: { backgroundColor?: string }) {
  return <div aria-hidden style={{ position: "fixed", inset: "0 0 auto 0", height: "env(safe-area-inset-top, 0px)", background: backgroundColor, zIndex: 50, pointerEvents: "none" }} />;
}
