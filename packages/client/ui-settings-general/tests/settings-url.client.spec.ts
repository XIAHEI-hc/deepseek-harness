import { describe, expect, it, vi } from 'vitest'
import {
  defaultSettingsSection, readSettingsRoute, writeSettingsRoute,
} from '../src/client/settings-url.ts'

describe('settings URL state', () => {
  it('decodes open state and requested section while ignoring unrelated parameters', () => {
    expect(readSettingsRoute({ search: '' })).toEqual({ open: false, sectionId: undefined })
    expect(readSettingsRoute({ search: '?keep=1' })).toEqual({ open: false, sectionId: undefined })
    expect(readSettingsRoute({ search: '?settings=account&keep=1' })).toEqual({ open: true, sectionId: 'account' })
    expect(readSettingsRoute({ search: '?settings=' })).toEqual({ open: true, sectionId: undefined })
    expect(readSettingsRoute({ search: '?settings' })).toEqual({ open: true, sectionId: undefined })
  })

  it('writes and clears only the settings parameter while keeping unrelated query and fragment', () => {
    const history = { replaceState: vi.fn() }
    const location = { pathname: '/chat', search: '?keep=1', hash: '#thread' }
    writeSettingsRoute(location, history, 'account')
    expect(history.replaceState).toHaveBeenLastCalledWith(null, '', '/chat?keep=1&settings=account#thread')
    writeSettingsRoute({ ...location, search: '?keep=1&settings=account' }, history, 'account')
    expect(history.replaceState).toHaveBeenCalledTimes(1)
    writeSettingsRoute({ ...location, search: '?keep=1&settings=account' }, history, undefined)
    expect(history.replaceState).toHaveBeenLastCalledWith(null, '', '/chat?keep=1#thread')
    writeSettingsRoute({ ...location, search: '' }, history, undefined)
    expect(history.replaceState).toHaveBeenCalledTimes(2)
  })

  it('prefers General as the default section and falls back to the first row', () => {
    expect(defaultSettingsSection([])).toBeUndefined()
    expect(defaultSettingsSection([{ id: 'account' }, { id: 'general' }])).toBe('general')
    expect(defaultSettingsSection([{ id: 'account' }, { id: 'models' }])).toBe('account')
  })
})
