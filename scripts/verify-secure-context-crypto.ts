/**
 * Reject `randomUUID` member access in browser code.
 *
 * Browsers expose `crypto.randomUUID` only in a secure context: a page served
 * over plain HTTP from a LAN address has the method missing, so a call throws
 * `TypeError`. The oxlint `no-restricted-properties` entry names `crypto`
 * exactly, which leaves nested receivers such as `globalThis.crypto` and
 * computed access unchecked. This gate parses the Client sources and rejects
 * every member access that spells `randomUUID`, whatever the receiver.
 * `crypto.getRandomValues` is unrestricted; mint UUIDs through
 * `@deepseek-ai/dsh-util-crypto` instead.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const GATE = 'verify-secure-context-crypto'
const root = resolve(import.meta.dirname, '..')

/**
 * Browser sources: the Web shell, every `packages/client/*` package's `src/`,
 * and the `src/client/` half of a package in any other group. The hand-written
 * root entries of the immediately-dynamic packages are `.js`, so both
 * extensions are scanned.
 */
const CLIENT_SOURCE = /^(?:apps\/web\/src\/|packages\/client\/[^/]+\/src\/|packages\/[^/]+\/[^/]+\/src\/client\/)[^/].*\.(?:tsx?|js)$/u

/** One `randomUUID` member access. */
export interface SecureContextCryptoUse {
  /** Repository-relative path with forward slashes. */
  file: string
  /** One-based line of the property name. */
  line: number
  /** One-based column of the property name. */
  column: number
  /** The accessed expression as the source spells it, for the report. */
  expression: string
}

/**
 * Whether a path belongs to the scanned browser sources.
 * @param file - repository-relative path with forward slashes.
 * @returns `true` for a Client TypeScript source.
 */
export function isClientSource(file: string): boolean {
  return CLIENT_SOURCE.test(file)
}

/**
 * The property name an element access computes, when it is a literal.
 * @param argument - index expression of the element access.
 * @returns the literal name, or undefined for a computed expression.
 */
function literalPropertyName(argument: ts.Expression): string | undefined {
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) return argument.text
  return undefined
}

/**
 * Find `randomUUID` member accesses in one source file.
 * @param file - repository-relative path, reported with each use.
 * @param text - TypeScript source.
 * @returns every matching member access in traversal order.
 */
export function findSecureContextCryptoUses(file: string, text: string): SecureContextCryptoUse[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const uses: SecureContextCryptoUse[] = []
  const report = (node: ts.Node, expression: string): void => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source))
    uses.push({ file, line: position.line + 1, column: position.character + 1, expression })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'randomUUID') {
      report(node.name, `${node.expression.getText(source)}.randomUUID`)
    } else if (ts.isElementAccessExpression(node)) {
      const property = literalPropertyName(node.argumentExpression)
      if (property === 'randomUUID') report(node.argumentExpression, `${node.expression.getText(source)}['randomUUID']`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return uses
}

/**
 * List the tracked and unignored Client sources.
 * @param repoRoot - repository root containing the Git index.
 * @returns repository-relative paths in Git order.
 * @throws when discovery omits any admitted root, so a narrowed corpus fails loudly.
 */
export function listClientSources(repoRoot: string): string[] {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'apps', 'packages'], {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).split('\0').filter(Boolean).filter(isClientSource)
  const roots = [
    'apps/web/src/',
    'packages/client/',
  ]
  for (const prefix of roots) {
    if (!files.some(file => file.startsWith(prefix))) {
      throw new Error(`${GATE}: source discovery found no Client file under ${prefix}`)
    }
  }
  if (!files.some(file => /^packages\/(?!client\/)[^/]+\/[^/]+\/src\/client\//u.test(file))) {
    throw new Error(`${GATE}: source discovery found no src/client source in a non-client package group`)
  }
  return files
}

/**
 * Scan the repository's browser sources.
 * @param repoRoot - repository root containing the Git index.
 * @returns every `randomUUID` member access, by file and line.
 */
export function scanSecureContextCrypto(repoRoot: string): SecureContextCryptoUse[] {
  return listClientSources(repoRoot)
    .flatMap(file => findSecureContextCryptoUses(file, readFileSync(resolve(repoRoot, file), 'utf8')))
}

/**
 * Report every use and set a failing exit code when one exists.
 * @param repoRoot - repository root.
 */
export function main(repoRoot: string = root): void {
  const uses = scanSecureContextCrypto(repoRoot)
  if (uses.length === 0) {
    console.log(`${GATE}: OK`)
    return
  }
  for (const use of uses) console.error(`${use.file}:${String(use.line)}:${String(use.column)}: ${use.expression}`)
  console.error(`${GATE}: ${String(uses.length)} randomUUID member access(es) in browser code. `
    + 'crypto.randomUUID is absent outside secure contexts (plain-HTTP LAN pages);'
    + ' import randomUUID from @deepseek-ai/dsh-util-crypto instead.')
  process.exitCode = 1
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
