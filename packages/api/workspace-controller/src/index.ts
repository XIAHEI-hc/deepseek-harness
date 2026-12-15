/** Host Workspace Remote owner: explicit commands and reconnect-safe state. */

import { isAbsolute, relative, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  WorkspaceManagedRequestConflictError,
  WorkspaceNameConflictError,
  type Workspace,
} from '@deepseek-ai/dsh-workspace'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WorkspaceCommands } from './commands.ts'
import { DirectoryPickerController } from './directory-picker.ts'
import { WorkspaceFeed, workspaceView } from './feed.ts'
import { installProjectContext } from './project-context.ts'
import {
  addProjectFile as storeProjectFile,
  listProjectFiles as readProjectFileList,
  MAX_PROJECT_FILE_BYTES,
  ProjectFileError,
  readProjectFile as loadProjectFile,
} from './project-files.ts'
import { defaultWorkspaceDirectory, validateDocumentsDirectory } from './default-directory.ts'
import type {
  AddProjectFileRequest,
  ProjectFileContentValue,
  ProjectFileListValue,
  ProjectFileValue,
  ReadProjectFileRequest,
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceArchiveAllSessionsRequest,
  WorkspaceArchiveAllSessionsValue,
  WorkspaceBaseline,
  WorkspaceCapabilities,
  WorkspaceCreateRequest,
  WorkspaceCreateValue,
  WorkspaceDeleteRequest,
  WorkspaceDeleteValue,
  WorkspaceFollowFrame,
  WorkspaceId,
  WorkspaceInsertBeforeRequest,
  WorkspaceInsertSessionBeforeRequest,
  WorkspaceMoveSessionRequest,
  WorkspaceMoveSessionValue,
  WorkspaceOrderValue,
  WorkspacePinSessionRequest,
  WorkspaceProjectFilesRequest,
  WorkspacePinValue,
  WorkspaceListValue,
  WorkspaceManagedCreateRequest,
  WorkspaceRenameRequest,
  WorkspaceSetInstructionsRequest,
  WorkspaceUnarchiveSessionRequest,
  WorkspaceUnpinSessionRequest,
  WorkspaceValue,
} from './types.ts'

export type * from './types.ts'
export { DirectoryPickerController } from './directory-picker.ts'

/** First-use directory policy for the Host account. */
export interface Config {
  /** Override the system Documents directory with a fully qualified path. */
  documentsDirectory?: string
  /** Maximum duration of the operating system's Documents lookup. */
  documentsLookupTimeoutMs?: number
  /**
   * Fixed personal directory of a managed platform runtime; composed together
   * with {@link managedProjectsRoot}, which together switch the controller into
   * managed mode.
   */
  personalWorkspacePath?: string
  /** Host-owned root under which managed project directories are allocated. */
  managedProjectsRoot?: string
}

/** Directory policy after schema defaults have been applied. */
type ResolvedConfig = Config & { documentsLookupTimeoutMs: number }

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Workspace business API and Remote namespace owner. */
    workspaceController: WorkspaceController
  }
}

/** Host service backing the generated `ctx.remote.workspace` namespace. */
export class WorkspaceController extends TypertRemoteService {
  static inject = ['remoteAccess', 'typert', 'workspaceRegistry']

  static Config: z<Config, ResolvedConfig> = z.object({
    documentsDirectory: z.string(),
    documentsLookupTimeoutMs: z.natural().min(1).default(10_000),
    personalWorkspacePath: z.string(),
    managedProjectsRoot: z.string(),
  })

  private readonly config: ResolvedConfig
  private readonly commands: WorkspaceCommands
  private readonly feed: WorkspaceFeed
  private readonly managed: boolean
  private readonly personalPath: string
  private readonly projectsRoot: string

  /**
   * @param ctx - Host context containing the Workspace registry.
   * @param config - first-use directory policy.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'workspaceController', { namespace: 'workspace' })
    ctx.typert.resources.register('workspace', { field: 'workspaceId' })
    this.config = WorkspaceController.Config(config)
    if (this.config.documentsDirectory !== undefined) validateDocumentsDirectory(this.config.documentsDirectory)
    const managed = resolveManagedMode(this.config)
    this.managed = managed !== undefined
    this.personalPath = managed?.personal ?? ''
    this.projectsRoot = managed?.projects ?? ''
    this.commands = new WorkspaceCommands(ctx)
    this.feed = new WorkspaceFeed(ctx)
    // This package is the Loader entry for both Remote owners it hosts: the
    // directory-picking seam is abstract and never an entry itself. The child
    // stays pending until a picking backend is composed, so a host without one
    // registers no picking namespace instead of answering an unservable verb.
    ctx.plugin(DirectoryPickerController)
    installProjectContext(ctx)
  }

  /**
   * Create or idempotently resolve one Workspace over an existing directory.
   * @param request - directory path to register.
   * @returns the Workspace and whether this call created it.
   */
  @Remote('create')
  create(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    if (this.managed) {
      return Promise.reject(new RemoteError(
        'workspace/managed-only',
        'this platform runtime creates projects by name; client-supplied paths are refused',
        {},
      ))
    }
    return this.commands.create(request)
  }

  /**
   * Report the Workspace capabilities this runtime composes.
   * @returns whether project directories are Host-managed.
   */
  @Remote('capabilities')
  capabilities(): WorkspaceCapabilities {
    return { managedProjects: this.managed }
  }

  /**
   * Resolve the fixed personal Workspace of a managed runtime, creating it on
   * first use. A personal (non-managed) runtime refuses the verb.
   * @returns the durable personal Workspace projection.
   */
  @Remote('ensurePersonal')
  async ensurePersonal(): Promise<WorkspaceValue> {
    if (!this.managed) throw notManaged('ensurePersonal')
    const workspace = await this.ctx.workspaceRegistry.ensurePersonal(this.personalPath)
    return { workspace: workspaceView(workspace, true) }
  }

  /**
   * Create one project from a display name and a retry-stable request id. The
   * Host allocates the directory under the configured managed root.
   * @param request - user-typed title and caller request id.
   * @returns the committed Workspace and whether this call created it.
   */
  @Remote('createManaged')
  async createManaged(request: WorkspaceManagedCreateRequest): Promise<WorkspaceCreateValue> {
    if (!this.managed) throw notManaged('createManaged')
    const title = request.title.trim()
    if (title === '' || title.length > 200) {
      throw new RemoteError('gateway/bad-request', 'project title must be 1-200 characters', {})
    }
    try {
      const result = await this.ctx.workspaceRegistry.createManaged({
        title,
        requestId: request.requestId,
        root: this.projectsRoot,
      })
      return { workspace: workspaceView(result.workspace), created: result.created }
    } catch (error) {
      if (error instanceof WorkspaceNameConflictError) {
        throw new RemoteError('workspace/name-conflict', error.message, { name: error.title }, { cause: error })
      }
      if (error instanceof WorkspaceManagedRequestConflictError) {
        throw new RemoteError('workspace/request-conflict', error.message, { requestId: error.requestId }, { cause: error })
      }
      if (error instanceof TypeError) {
        throw new RemoteError('gateway/bad-request', error.message, {}, { cause: error })
      }
      throw error
    }
  }

  /**
   * Initialize or reuse the default Workspace during first-use startup. The
   * directory name is fixed, so the Host never renames or relocates an
   * existing default; its initial title is that same name, which browser
   * consumers label in the reader's language.
   * @param signal - caller lifetime; cancels native directory lookup.
   * @returns the durable Workspace, or undefined when first-use initialization is ineligible; creates no Session or message.
   */
  @Remote('initializeDefault')
  async initializeDefault(signal: AbortSignal): Promise<WorkspaceValue | undefined> {
    // A managed runtime has exactly one personal directory; the first-use
    // Documents policy belongs to the personal product and never runs here.
    if (this.managed) return this.ensurePersonal()
    const workspace = await this.ctx.workspaceRegistry.initializeDefault(async () => {
      const timeout = AbortSignal.timeout(this.config.documentsLookupTimeoutMs)
      return await defaultWorkspaceDirectory(
        this.config.documentsDirectory, AbortSignal.any([signal, timeout]),
      )
    })
    return workspace === undefined ? undefined : { workspace: workspaceView(workspace) }
  }

  /**
   * Read every admitted Workspace once, for a caller that does not need the stream.
   * @returns the ordered Workspace projections this account may see.
   */
  @Remote('list')
  list(): WorkspaceListValue {
    const value = this.feed.baseline()
    const access = this.ctx.remoteAccess
    return {
      items: value.items
        .filter(item => access.allows({ kind: 'workspace', id: item.workspaceId }))
        .map(item => ({
          ...item,
          sessionIds: item.sessionIds.filter(sessionId => access.allows({ kind: 'session', id: sessionId })),
        })),
    }
  }

  /**
   * Rename one Workspace to a unique non-blank title.
   * @param request - Workspace identity and proposed title.
   * @returns the updated Workspace projection.
   */
  @Remote('rename')
  rename(request: WorkspaceRenameRequest): Promise<WorkspaceValue> {
    return this.commands.rename(request)
  }

  /**
   * Replace one Workspace's project instructions. Later turns of its Sessions
   * read the new text and record the revision they ran with.
   * @param request - Workspace identity and replacement text.
   * @returns the updated Workspace projection.
   */
  @Remote('setInstructions')
  setInstructions(request: WorkspaceSetInstructionsRequest): Promise<WorkspaceValue> {
    return this.commands.setInstructions(request)
  }

  /**
   * List the material files explicitly added to one project. Every returned
   * row names a version stored under the Workspace directory; a chat
   * attachment never appears here.
   * @param request - the Workspace whose material list is read.
   * @returns the stored versions, newest first.
   */
  @Remote('projectFiles')
  async projectFiles(request: WorkspaceProjectFilesRequest): Promise<ProjectFileListValue> {
    return { files: await readProjectFileList(this.workspaceFor(request.workspaceId)) }
  }

  /**
   * Add one file to a project's material list. A later add of the same display
   * name becomes another version; existing versions keep their bytes.
   * @param request - target Workspace, display name, and base64 content.
   * @returns the committed version.
   */
  @Remote('addProjectFile')
  async addProjectFile(request: AddProjectFileRequest): Promise<ProjectFileValue> {
    const workspace = this.workspaceFor(request.workspaceId)
    try {
      return { file: await storeProjectFile(workspace, request.name, request.contentBase64) }
    } catch (error) {
      throw projectFileRemoteError(error, request.name)
    }
  }

  /**
   * Read one stored project material version.
   * @param request - target Workspace and version identity.
   * @returns the version row and its base64 bytes.
   */
  @Remote('readProjectFile')
  async readProjectFile(request: ReadProjectFileRequest): Promise<ProjectFileContentValue> {
    const workspace = this.workspaceFor(request.workspaceId)
    try {
      const result = await loadProjectFile(workspace, request.fileId)
      return { file: result.file, contentBase64: result.content.toString('base64') }
    } catch (error) {
      throw projectFileRemoteError(error, undefined, request.fileId)
    }
  }

  /**
   * Remove one Workspace registration while retaining files and Sessions.
   * @param request - Workspace identity to remove.
   * @returns deletion confirmation.
   */
  @Remote('delete')
  delete(request: WorkspaceDeleteRequest): Promise<WorkspaceDeleteValue> {
    return this.commands.delete(request)
  }

  /**
   * Move one Workspace within the registry display order.
   * @param request - moved Workspace and optional anchor.
   * @returns the complete resulting Workspace order.
   */
  @Remote('insertBefore')
  insertBefore(request: WorkspaceInsertBeforeRequest): Promise<WorkspaceOrderValue> {
    return this.commands.insertBefore(request)
  }

  /**
   * Move one accounted Session within a Workspace.
   * @param request - Workspace, Session, and optional anchor identities.
   * @returns the updated Workspace projection.
   */
  @Remote('insertSessionBefore')
  insertSessionBefore(request: WorkspaceInsertSessionBeforeRequest): Promise<WorkspaceValue> {
    return this.commands.insertSessionBefore(request)
  }

  /**
   * Group one Session under a Workspace, or clear the grouping so it follows its cwd.
   * @param request - Session identity and the target Workspace, if any.
   * @returns the resulting grouping.
   */
  @Remote('moveSession')
  moveSession(request: WorkspaceMoveSessionRequest): Promise<WorkspaceMoveSessionValue> {
    return this.commands.moveSession(request)
  }

  /**
   * Hide one known Session from Workspace grouping surfaces.
   * @param request - Session identity to archive.
   * @returns the complete resulting archive set.
   */
  @Remote('archiveSession')
  archiveSession(request: WorkspaceArchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    return this.commands.archiveSession(request)
  }

  /**
   * Restore one archived Session to Workspace grouping surfaces.
   * @param request - Session identity to unarchive.
   * @returns the complete resulting archive set.
   */
  @Remote('unarchiveSession')
  unarchiveSession(request: WorkspaceUnarchiveSessionRequest): Promise<WorkspaceArchiveValue> {
    return this.commands.unarchiveSession(request)
  }

  /**
   * Hide every unarchived Session of one Workspace from grouping surfaces,
   * keeping the Workspace. Refused as `workspace/sessions-active` without a
   * write while any of them has running work.
   * @param request - Workspace identity.
   * @returns the complete resulting archive set and the Sessions this call archived.
   */
  @Remote('archiveAllSessions')
  archiveAllSessions(
    request: WorkspaceArchiveAllSessionsRequest,
  ): Promise<WorkspaceArchiveAllSessionsValue> {
    return this.commands.archiveAllSessions(request)
  }

  /**
   * Surface one known unarchived Session ahead of unpinned Sessions.
   * @param request - Session identity to pin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  @Remote('pinSession')
  pinSession(request: WorkspacePinSessionRequest): Promise<WorkspacePinValue> {
    return this.commands.pinSession(request)
  }

  /**
   * Remove one Session's pin without changing its saved Session order.
   * @param request - Session identity to unpin.
   * @returns the complete resulting pin set, most recently pinned first.
   */
  @Remote('unpinSession')
  unpinSession(request: WorkspaceUnpinSessionRequest): Promise<WorkspacePinValue> {
    return this.commands.unpinSession(request)
  }

  private workspaceFor(workspaceId: WorkspaceId): Workspace {
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) {
      throw new RemoteError('workspace/not-found', `Workspace "${workspaceId}" not found`, { workspaceId })
    }
    return workspace
  }

  /**
   * Stream a complete Workspace baseline followed by ordered increments. A
   * non-owner receives only the Workspaces and Sessions `allows()` admits.
   * When a delivered Workspace is no longer admitted at its next change or
   * the next order change, the stream sends a `replace` frame with the
   * complete filtered state instead of a `remove`, because a Client never
   * resurrects a removed Workspace; a `remove` frame reports a deletion and
   * reaches only a Client that received that Workspace.
   * @param signal - generation cancellation.
   * @returns baseline followed by ordered Workspace increments.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<WorkspaceFollowFrame> {
    const access = this.ctx.remoteAccess
    const visible = (workspaceId: WorkspaceId): boolean => access.allows({ kind: 'workspace', id: workspaceId })
    const sessions = (sessionIds: readonly SessionId[]): SessionId[] =>
      sessionIds.filter(sessionId => access.allows({ kind: 'session', id: sessionId }))
    /** Workspaces this generation has delivered and not yet removed. */
    const delivered = new Set<WorkspaceId>()
    /** The admitted part of `value`; it becomes the delivered set. */
    const filtered = (value: WorkspaceBaseline): WorkspaceBaseline => {
      const items = value.items.filter(item => visible(item.workspaceId))
      delivered.clear()
      for (const item of items) delivered.add(item.workspaceId)
      return {
        items: items.map(item => ({ ...item, sessionIds: sessions(item.sessionIds) })),
        archivedSessionIds: sessions(value.archivedSessionIds),
        pinnedSessionIds: sessions(value.pinnedSessionIds),
      }
    }
    for await (const frame of this.feed.follow(signal)) {
      switch (frame.type) {
        case 'baseline':
          yield { type: 'baseline', value: filtered(frame.value) }
          break
        case 'upsert': {
          const workspaceId = frame.workspace.workspaceId
          if (visible(workspaceId)) {
            delivered.add(workspaceId)
            yield { type: 'upsert', workspace: { ...frame.workspace, sessionIds: sessions(frame.workspace.sessionIds) } }
          } else if (delivered.has(workspaceId)) {
            yield { type: 'replace', value: filtered(this.feed.baseline()) }
          }
          break
        }
        case 'remove':
          if (delivered.delete(frame.workspaceId)) yield frame
          break
        case 'order':
          if (frame.workspaceIds.some(workspaceId => delivered.has(workspaceId) && !visible(workspaceId))) {
            yield { type: 'replace', value: filtered(this.feed.baseline()) }
          } else {
            yield { type: 'order', workspaceIds: frame.workspaceIds.filter(visible) }
          }
          break
        case 'archived':
          yield { type: 'archived', archivedSessionIds: sessions(frame.archivedSessionIds) }
          break
        case 'pinned':
          yield { type: 'pinned', pinnedSessionIds: sessions(frame.pinnedSessionIds) }
          break
        /* v8 ignore next -- closed follow-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

/**
 * Decide whether this runtime composes managed Workspaces, validating the pair
 * of paths once at construction so a misconfigured runtime fails loud at load.
 * @param config - resolved controller configuration.
 * @returns both paths when managed mode is configured, otherwise undefined.
 */
function resolveManagedMode(config: ResolvedConfig): { personal: string; projects: string } | undefined {
  const personal = config.personalWorkspacePath
  const projects = config.managedProjectsRoot
  if (personal === undefined && projects === undefined) return undefined
  if (personal === undefined || projects === undefined) {
    throw new Error('managed Workspaces require both personalWorkspacePath and managedProjectsRoot')
  }
  if (!isAbsolute(personal) || !isAbsolute(projects)) {
    throw new Error('managed Workspace paths must be fully qualified')
  }
  if (isWithin(personal, projects) || isWithin(projects, personal)) {
    throw new Error('personalWorkspacePath and managedProjectsRoot must not contain one another')
  }
  return { personal, projects }
}

/** Whether `candidate` is `root` itself or a descendant of it. */
function isWithin(root: string, candidate: string): boolean {
  const offset = relative(resolve(root), resolve(candidate))
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset))
}

/**
 * Map one project-file failure onto the stable Remote vocabulary.
 * @param error - failure raised while storing, listing, or reading material.
 * @param name - requested display name, when the failed verb had one.
 * @param fileId - requested version identity, when the failed verb had one.
 * @returns the Remote error, or the original failure when it is not a project-file refusal.
 */
function projectFileRemoteError(error: unknown, name?: string, fileId?: string): unknown {
  if (!(error instanceof ProjectFileError)) return error
  switch (error.code) {
    case 'invalid':
      return new RemoteError(
        'workspace/file-invalid',
        error.message,
        name === undefined ? {} : { name },
        { cause: error },
      )
    case 'too-large':
      return new RemoteError(
        'workspace/file-too-large',
        error.message,
        error.bytes === undefined
          ? { limit: MAX_PROJECT_FILE_BYTES }
          : { bytes: error.bytes, limit: MAX_PROJECT_FILE_BYTES },
        { cause: error },
      )
    case 'not-found':
      return new RemoteError(
        'workspace/file-not-found',
        error.message,
        { fileId: fileId ?? '' },
        { cause: error },
      )
  }
}

/** The stable refusal of a verb only a managed runtime composes. */
function notManaged(verb: string): RemoteError<'workspace/not-managed'> {
  return new RemoteError(
    'workspace/not-managed',
    `'${verb}' requires a managed platform runtime`,
    {},
  )
}

/* v8 ignore next 3 -- closed-union backstop. */
function assertNever(value: never): never {
  throw new Error(`unreachable Workspace follow frame: ${JSON.stringify(value)}`)
}

export default WorkspaceController
