/**
 * Project material dialog: lists the files explicitly added to one Workspace,
 * adds a local file as a new immutable version, and downloads a stored version.
 * A chat attachment never appears here; the Workspace id in the request is the
 * only ownership source.
 */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ProjectFileView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ProjectFilesDialogProps } from '../contract/slots.ts'
import css from './WorkspaceBrowser.module.css'

/** Largest project material version the Host accepts. */
const MAX_BYTES = 4 * 1024 * 1024

/** Encode one file's bytes for the JSON Remote carrier without spreading a huge array. */
async function base64Of(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

/** Decode one carrier payload back to bytes for a browser download. */
function bytesOf(contentBase64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * Render the project material dialog for the pending request.
 * @param props - shell overlay props, locale seat, and the Host project-file actions.
 * @returns the dialog element.
 */
export function ProjectFilesDialog({
  useProjectFilesRequest, settleProjectFiles, loadProjectFiles, addProjectFile, readProjectFile, t,
}: ProjectFilesDialogProps) {
  const request = useProjectFilesRequest(value => value)
  const input = useRef<HTMLInputElement | null>(null)
  const [files, setFiles] = useState<readonly ProjectFileView[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (request === null) return
    let cancelled = false
    setFiles([])
    setError(null)
    setLoading(true)
    loadProjectFiles(request.workspaceId).then((listed) => {
      if (cancelled) return
      setFiles(listed)
      setLoading(false)
    }, () => {
      if (cancelled) return
      setLoading(false)
      setError(t('project.files.loadFailed'))
    })
    return () => { cancelled = true }
  }, [request, loadProjectFiles, t])

  const close = (): void => {
    if (busy) return
    setError(null)
    settleProjectFiles()
  }

  const add = async (file: File): Promise<void> => {
    if (request === null) return
    if (file.size > MAX_BYTES) {
      setError(t('project.files.tooLarge'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const stored = await addProjectFile({
        workspaceId: request.workspaceId,
        name: file.name,
        contentBase64: await base64Of(file),
      })
      setFiles(current => [stored, ...current])
    } catch {
      setError(t('project.files.addFailed'))
    } finally {
      setBusy(false)
      if (input.current !== null) input.current.value = ''
    }
  }

  const download = async (file: ProjectFileView): Promise<void> => {
    if (request === null) return
    setError(null)
    try {
      const stored = await readProjectFile(request.workspaceId, file.fileId)
      const url = URL.createObjectURL(new Blob([bytesOf(stored.contentBase64)], { type: 'application/octet-stream' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = stored.file.name
      anchor.click()
      URL.revokeObjectURL(url)
    } catch {
      setError(t('project.files.loadFailed'))
    }
  }

  return (
    <Modal
      open={request !== null}
      onClose={close}
      closeLabel={t('close')}
      title={t('project.files.title')}
      {...request === null ? {} : { description: request.title }}
      footer={(
        <>
          <Button variant="outline" disabled={busy} onClick={close}>{t('close')}</Button>
          <Button variant="primary" disabled={busy || loading} onClick={() => { input.current?.click() }}>
            {t('project.files.add')}
          </Button>
        </>
      )}
    >
      <input
        ref={input}
        type="file"
        hidden
        data-testid="project-file-input"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (file !== undefined) void add(file)
        }}
      />
      {loading && <div role="status">{t('project.files.loading')}</div>}
      {error !== null && <div className={css.renameError} role="alert">{error}</div>}
      {!loading && error === null && files.length === 0 && <div role="status">{t('project.files.empty')}</div>}
      {files.length > 0 && (
        <ul className={css.fileList}>
          {files.map(file => (
            <li key={file.fileId} className={css.fileRow}>
              <span className={css.fileName}>{file.name}</span>
              <Button variant="outline" onClick={() => { void download(file) }}>{t('project.files.open')}</Button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}
