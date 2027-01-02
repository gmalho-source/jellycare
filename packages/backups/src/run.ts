import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackupKind } from './kinds.js'
import { effectiveSecrets, validateKind } from './kinds.js'
import { run } from './process.js'
import { DEFAULT_RETENTION, Restic, type RepositoryLocation } from './restic.js'
import {
  MYSQL_DUMP_COMPLETE,
  POSTGRES_DUMP_COMPLETE,
  assertDumpComplete,
  measure,
  type Prepared,
  type RunnerContext,
} from './runners/common.js'
import { prepareGit } from './runners/git.js'
import { preparePostgresBucket } from './runners/postgres-bucket.js'
import { prepareSftpMysql } from './runners/sftp-mysql.js'

export interface BackupJob {
  targetId: string
  siteId: string
  kind: BackupKind
  config: Record<string, string>
  secrets: Record<string, string>
  location: RepositoryLocation
  repositoryPassword: string
  /** Pasta do volume onde ficam os espelhos deste alvo. */
  workDir: string
  /** Ver `RunnerContext.filesSourceOverride`. */
  filesSourceOverride?: string
  /**
   * Onde o restauro de teste é feito. No worker, uma pasta do volume: o /tmp
   * do disco da máquina é pequeno e um site grande enchia-o. Por omissão, o
   * diretório temporário do sistema.
   */
  scratchDir?: string
}

export interface BackupOutcome {
  snapshotId: string
  bytesAdded: number
  totalBytes: number
  fileCount: number
  parts: Prepared['parts']
}

const PREPARADORES: Record<BackupKind, (ctx: RunnerContext) => Promise<Prepared>> = {
  postgres_bucket: preparePostgresBucket,
  sftp_mysql: prepareSftpMysql,
  git: prepareGit,
}

/**
 * Uma cópia: prepara, copia para o repositório e aplica a retenção.
 *
 * A retenção corre depois de uma cópia bem-sucedida e nunca antes: se a cópia
 * de hoje falhar, as antigas ficam todas onde estão.
 */
export async function runBackup(entrada: BackupJob): Promise<BackupOutcome> {
  const job = { ...entrada, secrets: effectiveSecrets(entrada.kind, entrada.config, entrada.secrets) }
  const erros = validateKind(job.kind, job.config, job.secrets)
  if (erros.length > 0) throw new Error(`Configuração inválida: ${erros.join(' ')}`)

  const prepared = await PREPARADORES[job.kind]({
    workDir: job.workDir,
    config: job.config,
    secrets: job.secrets,
    ...(job.filesSourceOverride ? { filesSourceOverride: job.filesSourceOverride } : {}),
  })

  const restic = new Restic(job.location, job.repositoryPassword)
  await restic.ensure()
  await restic.unlock()
  const summary = await restic.backup(
    prepared.stageDir,
    prepared.parts.map((part) => part.name),
    [`site:${job.siteId}`, `kind:${job.kind}`],
  )
  await restic.forget(DEFAULT_RETENTION)

  return { ...summary, parts: prepared.parts }
}

export interface RestoreTestOutcome {
  snapshotId: string
  snapshotTime: string
  checks: { name: string; ok: boolean; detail: string }[]
  restoredFiles: number
  restoredBytes: number
}

/**
 * O restauro de teste: a única forma honesta de dizer «a cópia funciona».
 *
 * Restaura o snapshot mais recente para uma pasta temporária e confere-o:
 *
 * - o dump da base de dados está lá, não está vazio e tem a marca de fim;
 * - os ficheiros estão lá, tantos quantos a cópia registou;
 * - o bundle do Git passa no `git bundle verify`;
 * - e o repositório passa no `restic check`, lendo de facto uma fração dos
 *   dados no bucket — um ficheiro corrompido lá não passava despercebido.
 *
 * A pasta temporária é apagada no fim, aconteça o que acontecer.
 */
export async function runRestoreTest(job: BackupJob, expected?: { fileCount?: number }): Promise<RestoreTestOutcome> {
  const restic = new Restic(job.location, job.repositoryPassword)
  const snapshots = await restic.snapshots()
  const ultimo = snapshots.at(-1)
  if (!ultimo) throw new Error('Não há nenhuma cópia para restaurar.')

  const base = job.scratchDir ?? tmpdir()
  await mkdir(base, { recursive: true })
  const destino = await mkdtemp(join(base, 'restauro-'))
  const checks: RestoreTestOutcome['checks'] = []
  try {
    await restic.restore(ultimo.id, destino)
    const total = await measure(destino)

    const dump = join(destino, 'database', 'database.sql')
    if (existsSync(dump)) {
      const marca = job.kind === 'sftp_mysql' ? MYSQL_DUMP_COMPLETE : POSTGRES_DUMP_COMPLETE
      try {
        await assertDumpComplete(dump, marca, 'base de dados')
        checks.push({ name: 'database', ok: true, detail: 'Dump completo, com a marca de fim.' })
      } catch (error) {
        checks.push({ name: 'database', ok: false, detail: (error as Error).message })
      }
    } else if (job.kind === 'postgres_bucket' || job.config.mysqlDatabase) {
      checks.push({ name: 'database', ok: false, detail: 'O dump da base de dados não está no restauro.' })
    }

    const ficheiros = join(destino, 'files')
    if (existsSync(ficheiros)) {
      const medidos = await measure(ficheiros)
      const esperados = expected?.fileCount
      // Com o número da última cópia, tem de bater certo — zero incluído: um
      // bucket vazio copia-se e restaura-se vazio. Sem ele, pelo menos um.
      const ok = esperados === undefined ? medidos.files > 0 : medidos.files === esperados
      checks.push({
        name: 'files',
        ok,
        detail: ok
          ? `${medidos.files} ficheiros restaurados.`
          : `${medidos.files} ficheiros restaurados, esperados ${esperados ?? 'mais de zero'}.`,
      })
    }

    const bundle = join(destino, 'repository', 'repository.bundle')
    if (existsSync(bundle)) {
      // O `git bundle verify` exige estar dentro de um repositório. O worker
      // não corre dentro de um, por isso a verificação faz-se num repositório
      // vazio criado só para isto.
      const vazio = join(destino, '.verificacao.git')
      try {
        await run('git', ['init', '--bare', '--quiet', vazio], { timeoutMs: 60_000 })
        await run('git', ['-C', vazio, 'bundle', 'verify', bundle], { timeoutMs: 30 * 60_000 })
        checks.push({ name: 'repository', ok: true, detail: 'Repositório íntegro (git bundle verify).' })
      } catch (error) {
        checks.push({ name: 'repository', ok: false, detail: (error as Error).message })
      }
    } else if (job.kind === 'git') {
      checks.push({ name: 'repository', ok: false, detail: 'O repositório não está no restauro.' })
    }

    try {
      await restic.check('1/20')
      checks.push({ name: 'integrity', ok: true, detail: 'restic check: 5% dos dados lidos e conferidos.' })
    } catch (error) {
      checks.push({ name: 'integrity', ok: false, detail: (error as Error).message })
    }

    return {
      snapshotId: ultimo.id,
      snapshotTime: ultimo.time,
      checks,
      restoredFiles: total.files,
      restoredBytes: total.bytes,
    }
  } finally {
    await rm(destino, { recursive: true, force: true })
  }
}

/** Apaga os espelhos de um alvo removido. As cópias no bucket ficam. */
export async function removeWorkDir(workDir: string): Promise<void> {
  if (existsSync(workDir)) {
    await rm(workDir, { recursive: true, force: true })
  }
}
