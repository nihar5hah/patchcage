// Opens the PatchCage workspace panel from outside React.
//
// A `/sandbox` or `/artex` command runs in the client command service, which
// owns no React state. The panel owns the form, so the command only asks for a
// mode and the panel switches to it.

/** Panel modes the workspace surface can show. */
export type PanelMode = 'profiles' | 'forge' | 'sandbox' | 'artex' | 'rea'

const listeners = new Set<(mode: PanelMode) => void>()
let pending: PanelMode | undefined

/** Ask the workspace panel to open one mode. */
export function openPatchcagePanel(mode: PanelMode): void {
  pending = mode
  for (const listener of listeners) listener(mode)
}

/** Consume a request made before the panel mounted. */
export function takePatchcagePanelMode(): PanelMode | undefined {
  const mode = pending
  pending = undefined
  return mode
}

/** Subscribe to panel requests; returns the disposer. */
export function onOpenPatchcagePanel(listener: (mode: PanelMode) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
