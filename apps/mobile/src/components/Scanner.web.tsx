/** No camera scanning in the web build: the Pair screen shows the form only. */
export function Scanner(_props: { onScan: (text: string) => void; paused: boolean }) {
  return null;
}
