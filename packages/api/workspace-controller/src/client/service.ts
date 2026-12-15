/** React-free Client Workspace service and command facade. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteFailure } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {
  AddProjectFileRequest,
  ProjectFileContentValue,
  ProjectFileView,
  WorkspaceCapabilities,
  WorkspaceManagedCreateRequest,
  WorkspaceView,
} from '../types.ts'
import type { ClientWorkspaceModel, WorkspaceSnapshot } from './model.ts'

/** Structured create failure for callers that distinguish Host business errors. */
export class WorkspaceCreateError extends Error {
  override readonly name = 'WorkspaceCreateError'

  /** @param rpcError - Host business or folded carrier failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`workspace create failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/**
 * Archive failed on the Host. `rpcError.code` distinguishes the active-session
 * refusals (`workspace/session-active` for one Session and
 * `workspace/sessions-active` for a Workspace's Sessions, whose details name
 * what still runs) from a missing Session or Workspace and a carrier fault.
 */
export class WorkspaceArchiveError extends Error {
  override readonly name = 'WorkspaceArchiveError'

  /** @param rpcError - Host business or folded carrier failure. */
  constructor(readonly rpcError: RemoteFailure) {
    super(`workspace session archive failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Bare observable source for the Workspace Controller snapshot. */
export interface WorkspaceSource {
  /** Read the identity-stable current snapshot. */
  getSnapshot(): WorkspaceSnapshot
  /**
   * Subscribe to snapshot changes.
   * @param listener - invalidation callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void
}

/** Workspace Controller's Client service face. */
export interface IWorkspaces {
  /** Host-authoritative Workspace rows, order, archive set, and follow lifecycle. */
  readonly list: WorkspaceSource
  /**
   * Register an existing path as a Workspace.
   * @param input - Host create payload.
   * @returns the created or idempotently resolved Workspace.
   */
  create(input: { path: string }): Promise<WorkspaceView>
  /**
   * Initialize or reuse the default Workspace.
   * @param signal - caller lifetime.
   * @returns the prepared Workspace, or undefined when first-use initialization is ineligible; rejects on preparation failure.
   */
  initializeDefault(signal?: AbortSignal): Promise<WorkspaceView | undefined>
  /**
   * Read whether this runtime Host-manages project directories.
   * @returns the capability projection.
   */
  capabilities(): Promise<WorkspaceCapabilities>
  /**
   * Resolve the fixed personal Workspace of a managed runtime.
   * @returns the durable personal Workspace.
   * @throws {WorkspaceCreateError} when the Host refuses or preparation fails.
   */
  ensurePersonal(): Promise<WorkspaceView>
  /**
   * Create one project from a name; the Host allocates its directory.
   * @param input - display title and retry-stable request id.
   * @returns the committed Workspace.
   * @throws {WorkspaceCreateError} with the Host's conflict or validation code.
   */
  createManaged(input: WorkspaceManagedCreateRequest): Promise<WorkspaceView>
  /**
   * List the material files explicitly added to one project.
   * @param workspaceId - the project whose material is listed.
   * @returns stored versions, newest first.
   */
  projectFiles(workspaceId: WorkspaceId): Promise<readonly ProjectFileView[]>
  /**
   * Add one file to a project's material list.
   * @param input - project, display name, and base64 bytes.
   * @returns the committed version.
   */
  addProjectFile(input: AddProjectFileRequest): Promise<ProjectFileView>
  /**
   * Read one stored project material version.
   * @param workspaceId - the project holding the file.
   * @param fileId - stable version identity.
   * @returns the version row and its base64 bytes.
   */
  readProjectFile(workspaceId: WorkspaceId, fileId: string): Promise<ProjectFileContentValue>
  /**
   * Read the Host-persisted project instructions for one Workspace before a save
   * decides whether another window changed them.
   * @param workspaceId - target Workspace.
   * @returns current instructions and revision.
   */
  readProjectInstructions(workspaceId: WorkspaceId): Promise<{ readonly instructions: string; readonly revision: number }>
  /**
   * Replace one Workspace's project instructions.
   * @param workspaceId - target Workspace.
   * @param instructions - new project instructions; empty clears them.
   * @returns the committed Workspace.
   */
  setInstructions(workspaceId: WorkspaceId, instructions: string): Promise<WorkspaceView>
  /**
   * Rename a Workspace.
   * @param workspaceId - target Workspace.
   * @param title - new display title.
   * @returns the renamed Workspace.
   */
  rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView>
  /**
   * Delete a Workspace registration without deleting Sessions or files.
   * @param workspaceId - target Workspace.
   */
  delete(workspaceId: WorkspaceId): Promise<void>
  /**
   * Move a Workspace within the Host registry order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - anchor Workspace; omitted appends.
   */
  insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void>
  /**
   * Archive a Session from Workspace grouping surfaces.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running work instead of refusing.
   * @throws {WorkspaceArchiveError} when the Host refuses; without `stopActivity` a Session with
   *   running work fails as `workspace/session-active`, its details naming what runs.
   */
  archiveSession(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void>
  /**
   * Unarchive a Session from the archived Session list.
   * @param sessionId - Session to unarchive.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>
  /**
   * Archive every unarchived Session of one Workspace, keeping the Workspace.
   * @param workspaceId - Workspace whose Sessions are archived.
   * @returns the Sessions this call archived, in Workspace order.
   * @throws {WorkspaceArchiveError} when the Host refuses; while any of those Sessions has running
   *   work the call fails as `workspace/sessions-active` without archiving any of them.
   */
  archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]>
  /**
   * Pin a Session ahead of unpinned Sessions on Workspace grouping surfaces.
   * @param sessionId - Session to pin.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Remove a Session's pin without changing its saved Session order.
   * @param sessionId - Session to unpin.
   */
  unpinSession(sessionId: SessionId): Promise<void>
  /**
   * Move a Session within one Workspace account.
   * @param workspaceId - owning Workspace.
   * @param sessionId - Session to move.
   * @param beforeSessionId - anchor Session; omitted appends.
   * @returns the changed Workspace.
   */
  insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView>
}

/** Owns the bare Workspace snapshot and Workspace-only commands. */
export class WorkspaceController extends Service implements IWorkspaces {
  readonly list: WorkspaceSource

  /**
   * @param ctx - Client root Context.
   * @param model - Remote-backed Workspace state model.
   */
  constructor(ctx: Context, private readonly model: ClientWorkspaceModel) {
    super(ctx, 'workspaces')
    this.list = model
  }

  async create(input: { path: string }): Promise<WorkspaceView> {
    const result = await this.model.create(input)
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value.workspace
  }

  async initializeDefault(signal?: AbortSignal): Promise<WorkspaceView | undefined> {
    const result = await this.model.initializeDefault(signal)
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value?.workspace
  }

  async capabilities(): Promise<WorkspaceCapabilities> {
    const result = await this.model.capabilities()
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value
  }

  async ensurePersonal(): Promise<WorkspaceView> {
    const result = await this.model.ensurePersonal()
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value.workspace
  }

  async createManaged(input: WorkspaceManagedCreateRequest): Promise<WorkspaceView> {
    const result = await this.model.createManaged(input)
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value.workspace
  }

  async projectFiles(workspaceId: WorkspaceId): Promise<readonly ProjectFileView[]> {
    const result = await this.model.projectFiles(workspaceId)
    if (!result.ok) throw commandError('project files', result.error)
    return result.value.files
  }

  async addProjectFile(input: AddProjectFileRequest): Promise<ProjectFileView> {
    const result = await this.model.addProjectFile(input)
    if (!result.ok) throw commandError('project file add', result.error)
    return result.value.file
  }

  async readProjectFile(workspaceId: WorkspaceId, fileId: string): Promise<ProjectFileContentValue> {
    const result = await this.model.readProjectFile({ workspaceId, fileId })
    if (!result.ok) throw commandError('project file read', result.error)
    return result.value
  }

  async readProjectInstructions(workspaceId: WorkspaceId): Promise<{ readonly instructions: string; readonly revision: number }> {
    const result = await this.model.refresh()
    if (!result.ok) throw commandError('instructions read', result.error)
    const workspace = result.value.items.find(item => item.workspaceId === workspaceId)
    if (workspace === undefined) throw new Error('workspace instructions read failed: workspace/not-found')
    return {
      instructions: workspace.instructions ?? '',
      revision: workspace.instructionsRevision ?? 0,
    }
  }

  async setInstructions(workspaceId: WorkspaceId, instructions: string): Promise<WorkspaceView> {
    const result = await this.model.setInstructions(workspaceId, instructions)
    if (!result.ok) throw commandError('instructions', result.error)
    return result.value.workspace
  }

  async rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> {
    const result = await this.model.rename(workspaceId, title)
    if (!result.ok) throw commandError('rename', result.error)
    return result.value.workspace
  }

  async delete(workspaceId: WorkspaceId): Promise<void> {
    const result = await this.model.delete(workspaceId)
    if (!result.ok) throw commandError('delete', result.error)
  }

  async insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> {
    const result = await this.model.insertBefore(workspaceId, beforeWorkspaceId)
    if (!result.ok) throw commandError('reorder', result.error)
  }

  async archiveSession(sessionId: SessionId, options: { readonly stopActivity?: boolean } = {}): Promise<void> {
    const result = await this.model.archiveSession(sessionId, options)
    if (!result.ok) throw new WorkspaceArchiveError(result.error)
  }

  async unarchiveSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.unarchiveSession(sessionId)
    if (!result.ok) throw commandError('session unarchive', result.error)
  }

  async archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]> {
    const result = await this.model.archiveAllSessions(workspaceId)
    if (!result.ok) throw new WorkspaceArchiveError(result.error)
    return result.value.newlyArchivedSessionIds
  }

  async pinSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.pinSession(sessionId)
    if (!result.ok) throw commandError('session pin', result.error)
  }

  async unpinSession(sessionId: SessionId): Promise<void> {
    const result = await this.model.unpinSession(sessionId)
    if (!result.ok) throw commandError('session unpin', result.error)
  }

  async insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView> {
    const result = await this.model.insertSessionBefore(workspaceId, sessionId, beforeSessionId)
    if (!result.ok) throw commandError('move', result.error)
    return result.value.workspace
  }
}

function commandError(operation: string, failure: RemoteFailure): Error {
  return new Error(`workspace ${operation} failed: ${failure.code}: ${failure.message}`)
}
