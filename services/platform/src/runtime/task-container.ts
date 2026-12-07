/**
 * Launch arguments of one task execution container.
 *
 * A task runs in its own unprivileged container with a read-only root
 * filesystem, no network, no capabilities, and exactly four mounts: the run's
 * read-only inputs, its work directory, its output directory, and a bounded
 * temporary directory. Nothing from the user's runtime space, the platform
 * source tree, the Docker socket, or another task appears in the argument list.
 *
 * @module @deepseek-ai/dsh-platform-services/runtime/task-container
 */

import { isAbsolute } from 'node:path'
import { SpaceError } from '../space/errors.ts'

/** One bind mount of a task container. */
export interface TaskMount {
  readonly hostPath: string
  /** One of `/input`, `/work`, `/output`, `/tmp`. */
  readonly containerPath: string
  readonly readOnly: boolean
}

/** One task container launch request. */
export interface TaskContainerSpec {
  readonly runId: string
  /** Immutable runtime image that contains the task tooling. */
  readonly image: string
  readonly uid: number
  readonly memoryLimitMb: number
  readonly cpuLimit: string
  readonly pidsLimit: number
  /** Exactly the four mounts built by {@link buildTaskMounts}. */
  readonly mounts: readonly TaskMount[]
}

/** Container path of read-only task inputs. */
export const TASK_INPUT_MOUNT = '/input'
/** Container path of the task work directory. */
export const TASK_WORK_MOUNT = '/work'
/** Container path of the task output directory. */
export const TASK_OUTPUT_MOUNT = '/output'
/** Container path of the bounded temporary directory. */
export const TASK_TMP_MOUNT = '/tmp'

/** Paths no task mount may expose to the executor. */
const FORBIDDEN_HOST_MARKERS = ['/var/run/docker.sock', 'docker.sock'] as const

/**
 * Build the four mounts of one task from platform-owned directories.
 * @param directories - absolute host paths of the run's input, work, output, and temporary directories.
 * @returns the fixed mount list.
 * @throws {SpaceError} `isolation-unavailable` for a relative, root, or forbidden host path.
 */
export function buildTaskMounts(directories: {
  readonly input: string
  readonly work: string
  readonly output: string
  readonly tmp: string
}): readonly TaskMount[] {
  const pairs: readonly (readonly [string, string, boolean])[] = [
    [directories.input, TASK_INPUT_MOUNT, true],
    [directories.work, TASK_WORK_MOUNT, false],
    [directories.output, TASK_OUTPUT_MOUNT, false],
    [directories.tmp, TASK_TMP_MOUNT, false],
  ]
  return pairs.map(([hostPath, containerPath, readOnly]) => {
    if (!isAbsolute(hostPath) || hostPath === '/' || hostPath === '') {
      throw new SpaceError('isolation-unavailable', 503, 'A task mount must name an absolute directory outside the filesystem root.')
    }
    if (FORBIDDEN_HOST_MARKERS.some(marker => hostPath.includes(marker))) {
      throw new SpaceError('isolation-unavailable', 503, 'A task mount may not expose the container runtime socket.')
    }
    return { hostPath, containerPath, readOnly }
  })
}

/**
 * Build the `docker run` argument list of one task container.
 * @param spec - run id, image, limits, and the four mounts.
 * @returns the complete argument list before the image name.
 * @throws {SpaceError} `isolation-unavailable` when the image is missing, the run id is malformed,
 * or the mount list is not exactly the four allowed targets.
 */
export function buildTaskContainerArgs(spec: TaskContainerSpec): string[] {
  if (!/^[0-9a-f]{32}$/.test(spec.runId)) throw new SpaceError('isolation-unavailable', 503, 'The task run id is not a server-generated identifier.')
  if (spec.image.trim() === '') throw new SpaceError('isolation-unavailable', 503, 'No task isolation image is configured; refusing uncontrolled execution.')
  const expected = new Map<string, boolean>([
    [TASK_INPUT_MOUNT, true],
    [TASK_WORK_MOUNT, false],
    [TASK_OUTPUT_MOUNT, false],
    [TASK_TMP_MOUNT, false],
  ])
  if (spec.mounts.length !== expected.size) throw new SpaceError('isolation-unavailable', 503, 'A task must mount exactly its input, work, output, and temporary directories.')
  for (const mount of spec.mounts) {
    const readOnly = expected.get(mount.containerPath)
    if (readOnly === undefined || readOnly !== mount.readOnly) {
      throw new SpaceError('isolation-unavailable', 503, 'A task mount targets a path outside the four allowed mount points.')
    }
    if (FORBIDDEN_HOST_MARKERS.some(marker => mount.hostPath.includes(marker))) {
      throw new SpaceError('isolation-unavailable', 503, 'A task mount may not expose the container runtime socket.')
    }
  }
  const args = [
    'run',
    '--rm',
    '--name', `dsh-task-${spec.runId}`,
    '--read-only',
    '--network', 'none',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(spec.pidsLimit),
    '--memory', `${String(spec.memoryLimitMb)}m`,
    '--cpus', spec.cpuLimit,
    '--user', `${String(spec.uid)}:${String(spec.uid)}`,
    '--workdir', TASK_WORK_MOUNT,
    '--tmpfs', '/run:rw,noexec,nosuid,nodev,size=16m',
  ]
  for (const mount of spec.mounts) args.push('-v', `${mount.hostPath}:${mount.containerPath}${mount.readOnly ? ':ro' : ''}`)
  args.push(spec.image)
  return args
}

/**
 * Refuse to prepare a task when no isolation image is configured.
 * @param image - configured task image.
 * @throws {SpaceError} `isolation-unavailable` when the image is blank.
 */
export function requireTaskIsolation(image: string): void {
  if (image.trim() === '') {
    throw new SpaceError('isolation-unavailable', 503, 'No task isolation image is configured; refusing uncontrolled execution.')
  }
}
