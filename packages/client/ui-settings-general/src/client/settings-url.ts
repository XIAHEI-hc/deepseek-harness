/** URL state for the Settings shell: the active section survives refresh and direct links. */

/** Query parameter carrying the open settings section id. */
export const SETTINGS_SECTION_PARAM = 'settings'

/** Settings state decoded from the current URL. */
export interface SettingsRoute {
  /** Whether the settings panel is open. */
  readonly open: boolean
  /** Requested section id, absent for a bare `?settings` link. */
  readonly sectionId: string | undefined
}

/**
 * Read the settings open state and requested section from a URL search string.
 * @param location - current location-like object exposing `search`.
 * @returns whether Settings is open and the requested section id.
 */
export function readSettingsRoute(location: Pick<Location, 'search'>): SettingsRoute {
  const params = new URLSearchParams(location.search)
  if (!params.has(SETTINGS_SECTION_PARAM)) return { open: false, sectionId: undefined }
  return { open: true, sectionId: params.get(SETTINGS_SECTION_PARAM) || undefined }
}

/**
 * Record the open settings section in the current history entry without adding a new entry.
 * Unrelated query parameters and the fragment stay intact.
 * @param location - current location-like object exposing pathname, search, and hash.
 * @param history - history-like object exposing `replaceState`.
 * @param sectionId - active section id, or undefined to close the settings URL state.
 */
export function writeSettingsRoute(
  location: Pick<Location, 'pathname' | 'search' | 'hash'>,
  history: Pick<History, 'replaceState'>,
  sectionId: string | undefined,
): void {
  const params = new URLSearchParams(location.search)
  if (sectionId === undefined) {
    if (!params.has(SETTINGS_SECTION_PARAM)) return
    params.delete(SETTINGS_SECTION_PARAM)
  } else {
    if (params.get(SETTINGS_SECTION_PARAM) === sectionId) return
    params.set(SETTINGS_SECTION_PARAM, sectionId)
  }
  const query = params.toString()
  const next = `${location.pathname}${query === '' ? '' : `?${query}`}${location.hash}`
  history.replaceState(null, '', next)
}

/**
 * Choose the default section for an open panel: General when registered, otherwise the first row.
 * @param rows - ordered settings section rows.
 * @returns the default section id, or undefined while no section is registered.
 */
export function defaultSettingsSection(rows: readonly { readonly id: string }[]): string | undefined {
  return rows.find(row => row.id === 'general')?.id ?? rows[0]?.id
}
