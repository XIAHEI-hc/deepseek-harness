/** Project-home material tab: immutable versions of the files added to one project. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ProjectFileView, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { W3HomeInjected, W3HomeProps } from './W3Home.tsx'
import css from './W3Home.module.css'

/** Largest material version accepted by the Host and the composer's project interface. */
const MAX_MATERIAL_BYTES = 4 * 1024 * 1024

/** Encode one picked file for the JSON Remote carrier. */
async function carrierBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

/** Decode one carrier payload for a browser download. */
function carrierBytes(contentBase64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Assign version numbers in list order: newest row of each name is the highest version. */
function versionNumbers(fileIds: readonly { readonly fileId: string; readonly name: string }[]): ReadonlyMap<string, number> {
  const totals = new Map<string, number>()
  for (const file of fileIds) totals.set(file.name, (totals.get(file.name) ?? 0) + 1)
  const seen = new Map<string, number>()
  const versions = new Map<string, number>()
  for (const file of fileIds) {
    const index = seen.get(file.name) ?? 0
    versions.set(file.fileId, (totals.get(file.name) ?? 1) - index)
    seen.set(file.name, index + 1)
  }
  return versions
}

/** Format one stored instant in the reader's locale; malformed data stays visible as-is. */
function addedAtText(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/** Props of the project material tab. */
export interface W3ProjectFilesProps {
  readonly workspaceId: WorkspaceId
  readonly projectFiles: W3HomeInjected['projectFiles']
  readonly addProjectFile: W3HomeInjected['addProjectFile']
  readonly readProjectFile: W3HomeInjected['readProjectFile']
  readonly t: W3HomeProps['t']
}

/**
 * Render the explicit material versions of one project.
 * @param props - project identity, material actions, and locale seat.
 * @returns the materials tab body.
 */
export function W3ProjectFiles({ workspaceId, projectFiles, addProjectFile, readProjectFile, t }: W3ProjectFilesProps) {
  const input = useRef<HTMLInputElement | null>(null)
  const [files, setFiles] = useState<readonly ProjectFileView[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setLoadError(false)
    projectFiles(workspaceId).then((listed) => {
      if (cancelled) return
      setFiles(listed)
      setLoading(false)
    }, () => {
      if (cancelled) return
      setLoading(false)
      setLoadError(true)
      setError(t('project.files.loadFailed'))
    })
    return () => { cancelled = true }
  }, [workspaceId, projectFiles, reload, t])

  const versions = useMemo(() => versionNumbers(files), [files])

  const add = async (file: File): Promise<void> => {
    if (busy || loading) return
    if (file.size > MAX_MATERIAL_BYTES) {
      setLoadError(false)
      setError(t('project.files.tooLarge'))
      if (input.current !== null) input.current.value = ''
      return
    }
    setBusy(true)
    setError(null)
    setLoadError(false)
    try {
      const stored = await addProjectFile({
        workspaceId,
        name: file.name,
        contentBase64: await carrierBase64(file),
      })
      setFiles(current => [stored, ...current])
    } catch {
      setError(t('project.files.addFailed'))
    } finally {
      setBusy(false)
      if (input.current !== null) input.current.value = ''
    }
  }

  const download = async (fileId: string): Promise<void> => {
    setError(null)
    try {
      const stored = await readProjectFile(workspaceId, fileId)
      const url = URL.createObjectURL(new Blob([carrierBytes(stored.contentBase64)], { type: 'application/octet-stream' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = stored.file.name
      anchor.click()
      URL.revokeObjectURL(url)
    } catch {
      setLoadError(false)
      setError(t('project.files.loadFailed'))
    }
  }

  return (
    <div className={css.filesPane} data-w3-project-files={workspaceId}>
      <div className={css.filesToolbar}>
        <input
          ref={input}
          type="file"
          hidden
          aria-label={t('project.files.add')}
          data-testid="w3-project-files-input"
          disabled={busy || loading}
          onChange={(event) => {
            const picked = event.target.files?.[0]
            if (picked !== undefined) void add(picked)
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={busy || loading}
          onClick={() => { input.current?.click() }}
        >
          {busy ? t('project.files.adding') : t('project.files.add')}
        </Button>
      </div>
      {loading && <div className={css.fileStatus} role="status">{t('project.files.loading')}</div>}
      {error !== null && (
        <div className={css.fileError} role="alert">
          <span>{error}</span>
          {loadError && (
            <Button variant="ghost" size="sm" onClick={() => { setReload(value => value + 1) }}>
              {t('w3.search.retry')}
            </Button>
          )}
        </div>
      )}
      {!loading && error === null && files.length === 0 && (
        <div className={css.fileEmpty} role="status">{t('project.files.empty')}</div>
      )}
      {files.length > 0 && (
        <ul className={css.fileList}>
          {files.map(file => (
            <li key={file.fileId} className={css.fileRow} data-project-file={file.fileId}>
              <span className={css.fileMain}>
                <span className={css.fileName}>{file.name}</span>
                <span className={css.fileMeta}>
                  {t('w3.project.files.version', { n: versions.get(file.fileId) ?? 1 })}
                  {' · '}
                  <time dateTime={file.addedAt}>{addedAtText(file.addedAt)}</time>
                </span>
              </span>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void download(file.fileId) }}>
                {t('project.files.open')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
