/**
 * Composer picker of archived assets.
 *
 * The picker lists the user's current assets, lets them choose whole versions,
 * and stores those choices as draft selections. Nothing becomes a permanent
 * session binding until the Host prepares the run at send time; closing the
 * picker or removing a chip only changes the draft.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SpaceAssetView, SpaceSelection } from './api.ts'
import css from './SpacePage.module.css'

/** Injected face of the composer picker. */
export interface ComposerSpacePickerFace {
  list(): Promise<readonly SpaceAssetView[]>
  selections(): Promise<readonly SpaceSelection[]>
  add(versionIds: readonly string[]): Promise<readonly SpaceSelection[]>
  validate(versionIds: readonly string[]): Promise<readonly VersionOutcome[]>
  remove(selectionId: string): Promise<boolean>
}

/** One version validation outcome. */
export interface VersionOutcome {
  readonly versionId: string
  readonly ok: boolean
  readonly reason?: string
}

/** Props of the composer picker. */
export type ComposerSpacePickerProps = PropsLocale<'space'> & InjectFace<ComposerSpacePickerFace>

/**
 * Render the composer library picker.
 * @param props - localized copy, the injected face, and the current conversation.
 * @returns the picker element.
 */
export function ComposerSpacePicker(props: ComposerSpacePickerProps): ReactNode {
  const t = props.t
  const [assets, setAssets] = useState<readonly SpaceAssetView[]>([])
  const [selections, setSelections] = useState<readonly SpaceSelection[]>([])
  const [open, setOpen] = useState(false)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [invalid, setInvalid] = useState<ReadonlyMap<string, string>>(new Map())
  const face = useRef(props)
  face.current = props

  useEffect(() => {
    let cancelled = false
    void face.current.list().then((value) => {
      if (!cancelled) setAssets(value)
    }, () => {
      if (!cancelled) setFailure(t('loadFailed', { reason: 'list' }))
    })
    void face.current.selections().then(async (value) => {
      if (cancelled) return
      setSelections(value)
      if (value.length === 0) return
      const outcomes = await face.current.validate(value.map(selection => selection.versionId))
      if (cancelled) return
      setInvalid(new Map(outcomes.filter(outcome => !outcome.ok).map(outcome => [outcome.versionId, outcome.reason ?? 'not-found'])))
    }, () => undefined)
    return () => { cancelled = true }
  }, [t])

  useEffect(() => {
    if (!open) return
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    globalThis.addEventListener('keydown', onKey)
    return () => { globalThis.removeEventListener('keydown', onKey) }
  }, [open])

  const toggle = (versionId: string): void => {
    setChecked((current) => {
      const next = new Set(current)
      if (next.has(versionId)) next.delete(versionId)
      else next.add(versionId)
      return next
    })
  }

  const confirm = async (): Promise<void> => {
    const versionIds = [...checked]
    if (versionIds.length === 0) { setOpen(false); return }
    try {
      const outcomes = await face.current.validate(versionIds)
      const valid = outcomes.filter(outcome => outcome.ok).map(outcome => outcome.versionId)
      const rejected = outcomes.filter(outcome => !outcome.ok)
      if (rejected.length > 0) {
        setInvalid(new Map(rejected.map(outcome => [outcome.versionId, outcome.reason ?? 'not-found'])))
        setFailure(t('selectionInvalid', { count: rejected.length }))
      }
      if (valid.length > 0) setSelections(await face.current.add(valid))
      if (rejected.length === 0) {
        setChecked(new Set())
        setOpen(false)
        setFailure(undefined)
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    }
  }

  const names = new Map(assets.map(asset => [asset.id, asset.name]))
  return (
    <div className={css.picker}>
      <button type="button" className={css.pickerButton} aria-expanded={open} onClick={() => { setOpen(value => !value) }}>
        {t('panel')}{selections.length === 0 ? '' : ` · ${String(selections.length)}`}
      </button>
      {selections.length === 0 ? null : (
        <ul className={css.chips} aria-label={t('selectedTitle')}>
          {selections.map(selection => (
            <li key={selection.id} className={invalid.has(selection.versionId) ? `${css.chip} ${css.chipInvalid}` : css.chip} title={invalid.get(selection.versionId)}>
              <span>{names.get(selection.assetId) ?? t('panel')}</span>
              <button
                type="button"
                aria-label={t('removeSelection')}
                onClick={() => {
                  void face.current.remove(selection.id).then((removed) => {
                    if (removed) setSelections(current => current.filter(item => item.id !== selection.id))
                  })
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {open ? (
        <div className={css.pickerPopover} role="dialog" aria-label={t('pickerTitle')}>
          <p className={css.pickerTitle}>{t('pickerTitle')}</p>
          {failure === undefined ? null : <p className={css.hint} role="alert">{failure}</p>}
          {assets.length === 0 ? <p className={css.hint}>{t('pickerEmpty')}</p> : (
            <ul className={css.pickerList}>
              {assets.map(asset => (
                <li key={asset.id} className={css.pickerRow}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked.has(asset.version.id)}
                      onChange={() => { toggle(asset.version.id) }}
                    />
                    <span>{asset.name}</span>
                  </label>
                  <span className={css.meta}>{t('versionLine', { n: asset.version.ordinal })} · {formatBytes(asset.version.size)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className={css.actions}>
            <button type="button" className={css.button} onClick={() => { setOpen(false) }}>{t('cancel')}</button>
            <button type="button" className={css.button} onClick={() => { void confirm() }}>{t('create')}</button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Format one byte count.
 * @param bytes - size in bytes.
 * @returns a short human-readable size.
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit] ?? 'KiB'}`
}
