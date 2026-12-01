/**
 * Explicit project material: files the user adds to a Workspace itself, as
 * distinct from a Session's chat attachments. Each add creates one immutable
 * version under `<workspace>/.dsh-project-files/<fileId>/`; a later add of the
 * same display name gets another version instead of replacing the old bytes.
 * The stored path is relative to the Workspace directory, so every Session in
 * the project can read it through its own tools and a result reference keeps
 * naming the version it used.
 *
 * @module @deepseek-ai/dsh-api-workspace-controller/src/project-files
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { ProjectFileView } from './types.ts'

/** Directory, relative to the Workspace root, that holds project material versions. */
export const PROJECT_FILES_DIRECTORY = '.dsh-project-files'

/** Largest file one Remote call accepts or returns. */
export const MAX_PROJECT_FILE_BYTES = 4 * 1024 * 1024

/** One version directory's name is a lowercase UUID. */
const FILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Why a project-file operation failed; the controller maps these to Remote errors. */
export type ProjectFileErrorCode = 'invalid' | 'too-large' | 'not-found'

/** A project-file operation refused without writing or returning content. */
export class ProjectFileError extends Error {
  /**
   * @param code - stable failure kind.
   * @param message - actionable description.
   */
  constructor(readonly code: ProjectFileErrorCode, message: string, readonly bytes?: number) {
    super(message)
    this.name = 'ProjectFileError'
  }
}

/** Stored sidecar describing one version. */
interface ProjectFileMeta {
  readonly name: string
  readonly addedAt: string
}

/** The storage root of one Workspace's project material. */
function projectFilesRoot(workspace: Workspace): string {
  return join(workspace.path, PROJECT_FILES_DIRECTORY)
}

/** Validate and normalize a display name; directories never flatten into a path. */
function displayName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > 200) {
    throw new ProjectFileError('invalid', 'project file name must be 1-200 characters')
  }
  if (/[\\/]/.test(trimmed) || trimmed === '.' || trimmed === '..' || /[\u0000-\u001f]/u.test(trimmed)) {
    throw new ProjectFileError('invalid', `project file name '${trimmed}' is not a plain file name`)
  }
  return trimmed
}

/** Decode the carrier's base64 payload, rejecting malformed or oversized input. */
function decodeContent(contentBase64: string): Buffer {
  const normalized = contentBase64.replace(/\s/gu, '')
  if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized)) {
    throw new ProjectFileError('invalid', 'project file content is not valid base64')
  }
  const buffer = Buffer.from(normalized, 'base64')
  if (buffer.byteLength > MAX_PROJECT_FILE_BYTES) {
    throw new ProjectFileError(
      'too-large',
      `project file is ${String(buffer.byteLength)} bytes; the limit is ${String(MAX_PROJECT_FILE_BYTES)}`,
    )
  }
  return buffer
}

/** Read one version's sidecar, or throw the stable not-found failure. */
async function readMeta(workspace: Workspace, fileId: string): Promise<ProjectFileMeta> {
  if (!FILE_ID_PATTERN.test(fileId)) throw notFound(fileId)
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(projectFilesRoot(workspace), fileId, 'meta.json'), 'utf8'),
    )
    if (parsed === null || typeof parsed !== 'object') throw notFound(fileId)
    const record = parsed as Record<string, unknown>
    if (typeof record.name !== 'string' || typeof record.addedAt !== 'string') throw notFound(fileId)
    return { name: record.name, addedAt: record.addedAt }
  } catch (error) {
    if (error instanceof ProjectFileError) throw error
    throw notFound(fileId)
  }
}

function notFound(fileId: string): ProjectFileError {
  return new ProjectFileError('not-found', `project file '${fileId}' is not stored in this Workspace`)
}

/** Project the stored version as its Remote row. */
function row(fileId: string, meta: ProjectFileMeta, size: number): ProjectFileView {
  return {
    fileId,
    name: meta.name,
    path: `${PROJECT_FILES_DIRECTORY}/${fileId}/${meta.name}`,
    size,
    addedAt: meta.addedAt,
  }
}

/**
 * List every complete project material version, newest first.
 * A directory without a committed sidecar is an interrupted add and stays hidden.
 * @param workspace - the project whose material list is read.
 * @returns the stored versions.
 */
export async function listProjectFiles(workspace: Workspace): Promise<ProjectFileView[]> {
  const root = projectFilesRoot(workspace)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
  const files: ProjectFileView[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !FILE_ID_PATTERN.test(entry.name)) continue
    let meta: ProjectFileMeta
    try {
      meta = await readMeta(workspace, entry.name)
    } catch {
      // A directory without a committed sidecar is an interrupted add; it is
      // not a usable file and must not appear in the list.
      continue
    }
    const size = await stat(join(root, entry.name, meta.name)).then(value => value.size, () => undefined)
    if (size === undefined) continue
    files.push(row(entry.name, meta, size))
  }
  return files.sort((left, right) => right.addedAt.localeCompare(left.addedAt)
    || left.name.localeCompare(right.name))
}

/**
 * Store one new project material version.
 * @param workspace - the project receiving the file.
 * @param name - display file name.
 * @param contentBase64 - file bytes encoded for the JSON carrier.
 * @returns the committed version.
 */
export async function addProjectFile(
  workspace: Workspace,
  name: string,
  contentBase64: string,
): Promise<ProjectFileView> {
  const display = displayName(name)
  const content = decodeContent(contentBase64)
  const fileId = randomUUID()
  const directory = join(projectFilesRoot(workspace), fileId)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, display), content, { flag: 'wx' })
  const meta: ProjectFileMeta = { name: display, addedAt: new Date().toISOString() }
  // The sidecar is written last: its presence is what makes the version visible.
  await writeFile(join(directory, 'meta.json'), JSON.stringify(meta), 'utf8')
  return row(fileId, meta, content.byteLength)
}

/**
 * Read one stored version's bytes.
 * @param workspace - the project holding the file.
 * @param fileId - stable version identity.
 * @returns the version row and its bytes.
 */
export async function readProjectFile(
  workspace: Workspace,
  fileId: string,
): Promise<{ file: ProjectFileView; content: Buffer }> {
  const meta = await readMeta(workspace, fileId)
  try {
    const path = join(projectFilesRoot(workspace), fileId, meta.name)
    const info = await stat(path)
    if (info.size > MAX_PROJECT_FILE_BYTES) {
      throw new ProjectFileError(
        'too-large',
        `project file is ${String(info.size)} bytes; the limit is ${String(MAX_PROJECT_FILE_BYTES)}`,
      )
    }
    return { file: row(fileId, meta, info.size), content: await readFile(path) }
  } catch (error) {
    if (error instanceof ProjectFileError) throw error
    throw notFound(fileId)
  }
}

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}
