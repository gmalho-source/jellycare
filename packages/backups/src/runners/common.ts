import { existsSync } from 'node:fs'
import { mkdir, open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * O que um executor deixa preparado para o restic copiar.
 *
 * A pasta de preparação vive no volume do worker e **persiste** entre cópias:
 * o espelho dos ficheiros só descarrega o que mudou, e o repositório Git só
 * vai buscar os commits novos. Um site de 5 GB não volta a descarregar 5 GB
 * todas as noites.
 */
export interface PreparedPart {
  /** `database`, `files` ou `repository`: o nome da pasta no snapshot. */
  name: 'database' | 'files' | 'repository'
  bytes: number
  files: number
}

export interface Prepared {
  stageDir: string
  parts: PreparedPart[]
}

export interface RunnerContext {
  /** Pasta de trabalho deste alvo, no volume. */
  workDir: string
  config: Record<string, string>
  secrets: Record<string, string>
  /**
   * Substitui a origem dos ficheiros por um caminho local. Só para os testes,
   * que não têm um bucket nem um servidor SFTP à mão.
   */
  filesSourceOverride?: string
}

export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  return dir
}

export async function measure(dir: string): Promise<{ bytes: number; files: number }> {
  if (!existsSync(dir)) return { bytes: 0, files: 0 }
  let bytes = 0
  let files = 0
  for (const entrada of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entrada.isFile()) continue
    files++
    bytes += (await stat(join(entrada.parentPath, entrada.name))).size
  }
  return { bytes, files }
}

/** As últimas linhas de um ficheiro, para confirmar que um dump terminou. */
export async function tail(path: string, bytes = 4096): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const inicio = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - inicio)
    await handle.read(buffer, 0, buffer.length, inicio)
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

/** Um dump que não terminou é pior do que nenhum: parece uma cópia. */
export async function assertDumpComplete(path: string, marker: RegExp, what: string): Promise<void> {
  const { size } = await stat(path)
  if (size === 0) throw new Error(`O dump de ${what} saiu vazio.`)
  if (!marker.test(await tail(path))) {
    throw new Error(`O dump de ${what} não terminou: falta a marca de fim. A cópia não foi guardada.`)
  }
}

export const POSTGRES_DUMP_COMPLETE = /-- PostgreSQL database dump complete/
export const MYSQL_DUMP_COMPLETE = /-- Dump completed/
