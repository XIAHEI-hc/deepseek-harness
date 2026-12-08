/**
 * Conversation-scoped execution boundaries for the embedded DSH surface.
 *
 * The registry binds every workspace, job, and artifact to one user and one
 * thread. It grants no cross-thread lookup, applies the first-action policy
 * before any tool can run, and owns cancellation/late-result bookkeeping. The
 * runtime container policy is checked separately and never trusts browser
 * fields for these decisions.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/isolation
 */

import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

/** Read capabilities the restricted conversation may request. */
export type EmbedCapability = 'read' | 'download'

/** Tools admitted before and after context binding. */
export type EmbedTool =
  | 'bind_context'
  | 'read_run'
  | 'read_metrics'
  | 'read_logs'
  | 'read_artifacts'

/** One admitted conversation thread. */
export interface ThreadBinding {
  readonly threadRef: string
  readonly userId: string
  readonly spaceKey: string
  readonly capabilities: readonly EmbedCapability[]
}

/** One registered job's ownership and lifecycle. */
export interface JobRecord {
  readonly jobId: string
  readonly userId: string
  readonly threadRef: string
  readonly label: string
  status: 'queued' | 'running' | 'cancelled' | 'succeeded' | 'failed'
  readonly outputs: string[]
}

/** Registry decisions are stable strings, safe to log and report. */
export type IsolationFailure =
  | 'THREAD_UNKNOWN'
  | 'THREAD_FOREIGN_USER'
  | 'RESOURCE_NOT_FOUND'
  | 'JOB_FOREIGN_THREAD'
  | 'JOB_LIMIT_REACHED'
  | 'JOB_NOT_RUNNING'
  | 'CAPABILITY_DENIED'
  | 'TOOL_FORBIDDEN'
  | 'CONTEXT_REQUIRED'
  | 'SNAPSHOT_TAMPERED'
  | 'PATH_ESCAPE'
  | 'CONTAINER_POLICY_INVALID'

/** One refused operation. */
export class IsolationError extends Error {
  /**
   * @param code - stable failure class.
   */
  constructor(readonly code: IsolationFailure) {
    super(code)
  }
}

/**
 * Bind one thread to one user and workspace. A later bind of the same user's
 * other thread cannot observe the first thread's resources.
 * @param binding - owner, workspace, and allowed read capabilities.
 * @returns the stored binding.
 */
export class EmbedThreadRegistry {
  private readonly threads = new Map<string, ThreadBinding>()
  private readonly jobs = new Map<string, JobRecord>()
  private readonly artifacts = new Map<string, { userId: string; threadRef: string }>()
  private readonly workspaces = new Map<string, { userId: string; spaceKey: string }>()
  private readonly jobLimit: number

  /**
   * @param options - per-thread job quota.
   */
  constructor(options: { readonly jobLimit?: number } = {}) {
    this.jobLimit = options.jobLimit ?? 8
  }

  /** Bind a thread and register its exclusive workspace. */
  bind(binding: ThreadBinding): ThreadBinding {
    const existing = this.threads.get(binding.threadRef)
    if (existing !== undefined) {
      if (existing.userId !== binding.userId || existing.spaceKey !== binding.spaceKey) {
        throw new IsolationError('THREAD_FOREIGN_USER')
      }
      return existing
    }
    this.threads.set(binding.threadRef, binding)
    this.workspaces.set(binding.spaceKey, { userId: binding.userId, spaceKey: binding.spaceKey })
    return binding
  }

  /** Resolve a thread only for its owning user. */
  thread(userId: string, threadRef: string): ThreadBinding {
    const binding = this.threads.get(threadRef)
    if (binding === undefined) throw new IsolationError('THREAD_UNKNOWN')
    if (binding.userId !== userId) throw new IsolationError('THREAD_FOREIGN_USER')
    return binding
  }

  /** Register one artifact for one thread. */
  registerArtifact(userId: string, threadRef: string, artifactId: string): void {
    this.thread(userId, threadRef)
    this.artifacts.set(artifactId, { userId, threadRef })
  }

  /** Refuse a guessed or foreign workspace, job, or artifact id. */
  assertResource(userId: string, threadRef: string, kind: 'workspace' | 'job' | 'artifact', id: string): void {
    this.thread(userId, threadRef)
    if (kind === 'workspace') {
      const workspace = this.workspaces.get(id)
      if (workspace === undefined || workspace.userId !== userId) throw new IsolationError('RESOURCE_NOT_FOUND')
      if (id !== this.thread(userId, threadRef).spaceKey) throw new IsolationError('RESOURCE_NOT_FOUND')
      return
    }
    if (kind === 'artifact') {
      const artifact = this.artifacts.get(id)
      if (artifact === undefined || artifact.userId !== userId || artifact.threadRef !== threadRef) {
        throw new IsolationError('RESOURCE_NOT_FOUND')
      }
      return
    }
    const job = this.jobs.get(id)
    if (job === undefined || job.userId !== userId) throw new IsolationError('RESOURCE_NOT_FOUND')
    if (job.threadRef !== threadRef) throw new IsolationError('JOB_FOREIGN_THREAD')
  }

  /** Create one job under the thread quota. */
  startJob(userId: string, threadRef: string, jobId: string, label: string): JobRecord {
    const binding = this.thread(userId, threadRef)
    if (!binding.capabilities.includes('read')) throw new IsolationError('CAPABILITY_DENIED')
    if (this.threadJobs(userId, threadRef).filter((job) => job.status === 'queued' || job.status === 'running').length >= this.jobLimit) {
      throw new IsolationError('JOB_LIMIT_REACHED')
    }
    if (this.jobs.has(jobId)) throw new IsolationError('JOB_LIMIT_REACHED')
    const job: JobRecord = { jobId, userId, threadRef, label, status: 'queued', outputs: [] }
    this.jobs.set(jobId, job)
    return job
  }

  /** Move a queued job to running. */
  runJob(userId: string, threadRef: string, jobId: string): void {
    const job = this.job(userId, threadRef, jobId)
    if (job.status !== 'queued') throw new IsolationError('JOB_NOT_RUNNING')
    job.status = 'running'
  }

  /** Append output only to the owning thread's running job. */
  appendOutput(userId: string, threadRef: string, jobId: string, text: string): void {
    const job = this.job(userId, threadRef, jobId)
    if (job.status === 'cancelled') throw new IsolationError('JOB_NOT_RUNNING')
    job.outputs.push(text)
  }

  /** Cancel a job; a late completion is ignored. */
  cancelJob(userId: string, threadRef: string, jobId: string): JobRecord {
    const job = this.job(userId, threadRef, jobId)
    if (job.status === 'queued' || job.status === 'running') job.status = 'cancelled'
    return job
  }

  /** Settle a running job; cancelled jobs keep their cancellation. */
  settleJob(userId: string, threadRef: string, jobId: string, status: 'succeeded' | 'failed'): void {
    const job = this.job(userId, threadRef, jobId)
    if (job.status !== 'running') return
    job.status = status
  }

  /** Snapshot one thread's jobs without revealing other threads. */
  listJobs(userId: string, threadRef: string): readonly JobRecord[] {
    this.thread(userId, threadRef)
    return this.threadJobs(userId, threadRef)
  }

  /** After restart, return jobs still marked running so the supervisor can adopt or kill them. */
  reconcile(liveJobIds: readonly string[]): readonly string[] {
    return [...this.jobs.values()]
      .filter((job) => job.status === 'running' && !liveJobIds.includes(job.jobId))
      .map((job) => job.jobId)
  }

  private threadJobs(userId: string, threadRef: string): JobRecord[] {
    return [...this.jobs.values()].filter((job) => job.userId === userId && job.threadRef === threadRef)
  }

  private job(userId: string, threadRef: string, jobId: string): JobRecord {
    const job = this.jobs.get(jobId)
    if (job === undefined) throw new IsolationError('RESOURCE_NOT_FOUND')
    if (job.userId !== userId) throw new IsolationError('RESOURCE_NOT_FOUND')
    if (job.threadRef !== threadRef) throw new IsolationError('JOB_FOREIGN_THREAD')
    return job
  }
}

/**
 * Apply the first-action policy. A fresh thread may only bind context; the
 * restricted profile admits the four read tools and never a shell or web tool.
 * @param tool - requested tool name.
 * @param contextBound - whether the server confirmed the context snapshot.
 * @returns nothing when admitted.
 */
export function authorizeEmbedTool(tool: string, contextBound: boolean): void {
  if (!['bind_context', 'read_run', 'read_metrics', 'read_logs', 'read_artifacts'].includes(tool)) {
    throw new IsolationError('TOOL_FORBIDDEN')
  }
  if (tool !== 'bind_context' && !contextBound) throw new IsolationError('CONTEXT_REQUIRED')
}

/**
 * Validate a context snapshot's hash before it reaches a model or job.
 * @param expectedSha256 - hash bound by the server grant.
 * @param snapshot - canonical snapshot bytes.
 */
export function validateSnapshot(expectedSha256: string, snapshot: string): void {
  const actual = createHash('sha256').update(snapshot).digest('hex')
  if (actual !== expectedSha256) throw new IsolationError('SNAPSHOT_TAMPERED')
}

/**
 * Resolve a workspace-relative path and reject absolute, parent, and symlink
 * traversal outside the mounted workspace root.
 * @param root - real mounted workspace root.
 * @param requested - untrusted relative path.
 * @returns the resolved path.
 */
export function safeWorkspacePath(root: string, requested: string): string {
  if (isAbsolute(requested) || requested.includes('\0')) throw new IsolationError('PATH_ESCAPE')
  const resolved = resolve(root, requested)
  const relativePath = relative(root, resolved)
  if (relativePath.startsWith('..') || isAbsolute(relativePath)) throw new IsolationError('PATH_ESCAPE')
  try {
    const rootReal = realpathSync(root)
    const targetReal = realpathSync(resolved)
    const targetRelative = relative(rootReal, targetReal)
    if (targetRelative.startsWith('..') || isAbsolute(targetRelative)) throw new IsolationError('PATH_ESCAPE')
    if (lstatSync(resolved).isSymbolicLink()) throw new IsolationError('PATH_ESCAPE')
  } catch (error) {
    if (error instanceof IsolationError) throw error
    // A missing path has no symlink to follow; the lexical check above stands.
  }
  return resolved
}

/** Container facts checked before any runtime is launched. */
export interface ContainerIsolationPolicy {
  readonly dockerSocketMounted: boolean
  readonly workspaceReadOnly: boolean
  readonly inputReadOnly: boolean
  readonly businessNetwork: boolean
  readonly sourceMounts: readonly string[]
  readonly secretEnvNames: readonly string[]
}

/**
 * Refuse a runtime container that could read source/secrets, write inputs, reach
 * the business network, or touch the Docker socket.
 * @param policy - resolved facts from the launcher.
 */
export function assertContainerIsolation(policy: ContainerIsolationPolicy): void {
  if (policy.dockerSocketMounted) throw new IsolationError('CONTAINER_POLICY_INVALID')
  if (!policy.workspaceReadOnly || !policy.inputReadOnly) throw new IsolationError('CONTAINER_POLICY_INVALID')
  if (policy.businessNetwork) throw new IsolationError('CONTAINER_POLICY_INVALID')
  if (policy.sourceMounts.length > 0) throw new IsolationError('CONTAINER_POLICY_INVALID')
  if (policy.secretEnvNames.length > 0) throw new IsolationError('CONTAINER_POLICY_INVALID')
}
