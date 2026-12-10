/**
 * Name-only project creation for a managed platform runtime. One dialog
 * opening mints one request id; a failed submit retries that same id, so a
 * lost response can never create a second project. The id comes from
 * `@deepseek-ai/dsh-util-crypto`, because `crypto.randomUUID` is absent on
 * plain-HTTP LAN pages.
 */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import css from './WorkspaceBrowser.module.css'

/** Props of the managed project-creation dialog. */
export interface NewProjectDialogProps {
  /** Whether the dialog is open; opening resets the draft and mints a request id. */
  readonly open: boolean
  /** Locale seat shared with the browsing region. */
  readonly t: WorkspaceBrowserProps['t']
  /** Host call that creates the project and returns its durable row. */
  readonly createProject: (input: { readonly title: string; readonly requestId: string }) => Promise<WorkspaceView>
  /** Called with the committed Workspace when creation succeeds. */
  readonly onCreated: (workspaceId: WorkspaceId) => void
  /** Called on cancel and after success. */
  readonly onClose: () => void
}

/** The localized conflict line for a refused title, or undefined for another failure. */
function conflictMessage(reason: unknown, title: string, t: WorkspaceBrowserProps['t']): string | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceCreateError') return undefined
  const rpcError = (reason as { rpcError?: { code?: string; details?: { name?: string } } }).rpcError
  if (rpcError?.code !== 'workspace/name-conflict') return undefined
  return t('project.conflict', { name: rpcError.details?.name ?? title })
}

/**
 * Render the compact create-project dialog.
 * @param props - dialog state, create action, and locale seat.
 * @returns the dialog element.
 */
export function NewProjectDialog({ open, t, createProject, onCreated, onClose }: NewProjectDialogProps) {
  const requestId = useRef('')
  const composing = useRef(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    requestId.current = randomUUID()
    setTitle('')
    setError(null)
    setBusy(false)
  }, [open])

  const trimmed = title.trim()
  const submit = (): void => {
    if (busy || trimmed === '') return
    setBusy(true)
    setError(null)
    createProject({ title: trimmed, requestId: requestId.current }).then((workspace) => {
      setBusy(false)
      onCreated(workspace.workspaceId)
    }, (reason: unknown) => {
      setBusy(false)
      setError(conflictMessage(reason, trimmed, t)
        ?? (reason instanceof Error ? reason.message : String(reason)))
    })
  }
  const close = (): void => {
    if (busy) return
    setError(null)
    onClose()
  }

  return (
    <Modal
      open={open}
      onClose={close}
      closeLabel={t('close')}
      title={t('project.new')}
      footer={(
        <>
          <Button variant="outline" disabled={busy} onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy || trimmed === ''} onClick={submit}>
            {busy ? t('project.creating') : t('project.create')}
          </Button>
        </>
      )}
    >
      <input
        className={css.renameInput}
        value={title}
        aria-label={t('project.field')}
        placeholder={t('project.field')}
        data-modal-autofocus
        disabled={busy}
        maxLength={200}
        onFocus={(event) => { event.target.select() }}
        onChange={(event) => { setTitle(event.target.value); setError(null) }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !composing.current) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {error !== null && <div className={css.renameError} role="alert">{error}</div>}
    </Modal>
  )
}
