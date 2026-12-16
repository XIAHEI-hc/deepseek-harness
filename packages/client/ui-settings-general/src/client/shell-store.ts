/** Shared settings viewing state for its mouse and command entry points. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'

type State = { open: boolean; activeId: string | undefined }
type Actions = {
  open(draft: State): void
  close(draft: State): void
  select(draft: State, id: string): void
  openSection(draft: State, id: string): void
}

/** Initial panel state for a shell created from a restored URL. */
export interface SettingsShellInitialState {
  /** Whether the panel starts open. */
  readonly open?: boolean
  /** Requested section id restored from the URL. */
  readonly activeId?: string | undefined
}

/**
 * Declare the settings dialog state and its complete mutation API.
 * @param initial - optional restored panel state from the current URL.
 * @returns one root-scoped store handle for the settings shell.
 */
export function createSettingsShellStore(initial: SettingsShellInitialState = {}): EngineStoreHandle<State, Actions> {
  return defineStore({
    init: (): State => ({ open: initial.open ?? false, activeId: initial.activeId }),
    actions: {
      open: (d) => { d.open = true },
      close: (d) => { d.open = false; d.activeId = undefined },
      select: (d, id: string) => { d.activeId = id },
      openSection: (d, id: string) => { d.activeId = id; d.open = true },
    },
  })
}
