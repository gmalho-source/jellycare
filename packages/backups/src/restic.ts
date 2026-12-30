import { createHmac } from 'node:crypto'
import { CommandError, run } from './process.js'

/**
 * O repositório restic de um alvo de backup.
 *
 * Um repositório por alvo, em `<bucket>/<site>/<alvo>`: apagar um site não
 * mexe nos outros, e a password de cada um é diferente. As cópias são
 * cifradas pelo restic antes de saírem da máquina, deduplicadas (só o que
 * mudou sobe) e comprimidas.
 *
 * A password de cada repositório deriva da chave-mestra
 * (`JELLYCARE_BACKUP_REPO_KEY`) e do id do alvo. Não fica guardada em lado
 * nenhum — e por isso **perder a chave-mestra é perder todas as cópias**. Ver
 * `docs/backups.md`.
 */

export interface RepositoryLocation {
  /** `s3:https://endpoint/bucket/caminho`, ou um caminho local nos testes. */
  repository: string
  /** Credenciais do bucket das cópias. Vazio num repositório local. */
  env: Record<string, string>
}

export interface RetentionPolicy {
  daily: number
  weekly: number
  monthly: number
}

export const DEFAULT_RETENTION: RetentionPolicy = { daily: 7, weekly: 4, monthly: 12 }

export function repositoryPassword(masterKey: string, targetId: string): string {
  return createHmac('sha256', masterKey).update(`jellycare-backup:${targetId}`).digest('base64url')
}

export function repositoryFor(
  base: { endpoint?: string; bucket?: string; localPath?: string; accessKeyId?: string; secretAccessKey?: string },
  siteId: string,
  targetId: string,
): RepositoryLocation {
  if (base.localPath) return { repository: `${base.localPath}/${siteId}/${targetId}`, env: {} }
  if (!base.endpoint || !base.bucket || !base.accessKeyId || !base.secretAccessKey) {
    throw new Error('Repositório de backups por configurar: faltam o endpoint, o bucket ou as chaves.')
  }
  const endpoint = base.endpoint.replace(/\/+$/, '')
  return {
    repository: `s3:${endpoint}/${base.bucket}/${siteId}/${targetId}`,
    env: { AWS_ACCESS_KEY_ID: base.accessKeyId, AWS_SECRET_ACCESS_KEY: base.secretAccessKey },
  }
}

export interface BackupSummary {
  snapshotId: string
  bytesAdded: number
  totalBytes: number
  fileCount: number
}

export interface SnapshotInfo {
  id: string
  time: string
  paths: string[]
  tags?: string[]
}

/**
 * O restic disse que não há repositório neste sítio?
 *
 * O código de saída 10 diz isso a partir do restic 0.17; as versões
 * anteriores (a da Debian é a 0.14) só o dizem por extenso.
 */
export function repositoryMissing(error: unknown): boolean {
  if (!(error instanceof CommandError)) return false
  if (/wrong password|no key found/i.test(error.stderr)) return false
  return (
    error.code === 10 ||
    /Is there a repository at the following location|unable to open config file|repository does not exist/i.test(
      error.stderr,
    )
  )
}

export class Restic {
  constructor(
    private readonly location: RepositoryLocation,
    private readonly password: string,
  ) {}

  private env(): Record<string, string> {
    return {
      ...this.location.env,
      RESTIC_REPOSITORY: this.location.repository,
      RESTIC_PASSWORD: this.password,
      RESTIC_CACHE_DIR: process.env.RESTIC_CACHE_DIR ?? '/tmp/restic-cache',
    }
  }

  private restic(args: string[], timeoutMs = 6 * 60 * 60_000) {
    return run('restic', args, { env: this.env(), timeoutMs })
  }

  /**
   * Cria o repositório na primeira cópia; nas seguintes não faz nada.
   *
   * Só cria quando o restic diz mesmo que não há repositório. Uma password
   * errada, uma chave do bucket revogada ou uma falha momentânea do B2 num
   * repositório que existe têm de aparecer como são — não escondidas atrás
   * de um `init` que falha por o repositório já existir.
   */
  async ensure(): Promise<void> {
    try {
      await this.restic(['cat', 'config'], 120_000)
    } catch (error) {
      if (!repositoryMissing(error)) throw error
      await this.restic(['init'], 120_000)
    }
  }

  /**
   * Copia uma pasta. `cwd` e o caminho relativo fazem os ficheiros aparecerem
   * no repositório como `database/…` e `files/…`, e não com o caminho do
   * disco do worker — o que tornaria um restauro noutra máquina confuso.
   */
  async backup(dir: string, paths: string[], tags: string[]): Promise<BackupSummary> {
    const args = ['backup', '--json', '--compression', 'auto', ...tags.flatMap((t) => ['--tag', t]), ...paths]
    const { stdout } = await run('restic', args, { env: this.env(), cwd: dir, timeoutMs: 6 * 60 * 60_000 })
    const summary = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((message) => message.message_type === 'summary')
    if (!summary || typeof summary.snapshot_id !== 'string') {
      throw new Error('O restic terminou sem resumo da cópia.')
    }
    return {
      snapshotId: summary.snapshot_id,
      bytesAdded: Number(summary.data_added ?? 0),
      totalBytes: Number(summary.total_bytes_processed ?? 0),
      fileCount: Number(summary.total_files_processed ?? 0),
    }
  }

  async snapshots(): Promise<SnapshotInfo[]> {
    const { stdout } = await this.restic(['snapshots', '--json'], 300_000)
    return JSON.parse(stdout || '[]') as SnapshotInfo[]
  }

  async restore(snapshotId: string, target: string): Promise<void> {
    await this.restic(['restore', snapshotId, '--target', target])
  }

  /**
   * Verifica a integridade do repositório, lendo de facto uma fração dos
   * dados. Sem `--read-data-subset` o restic só confere a estrutura, e um
   * ficheiro corrompido no bucket passava.
   */
  async check(subset = '1/20'): Promise<void> {
    await this.restic(['check', `--read-data-subset=${subset}`])
  }

  /**
   * Aplica a retenção. O que sai do repositório fica ainda 30 dias no bucket,
   * pela regra de versões do B2 (ver `docs/backups.md`): um `forget` errado,
   * ou malicioso, não destrói nada de imediato.
   */
  async forget(policy: RetentionPolicy = DEFAULT_RETENTION): Promise<void> {
    await this.restic([
      'forget',
      '--prune',
      '--keep-daily', String(policy.daily),
      '--keep-weekly', String(policy.weekly),
      '--keep-monthly', String(policy.monthly),
    ])
  }

  /** Liberta um repositório preso por um worker que morreu a meio. */
  async unlock(): Promise<void> {
    await this.restic(['unlock'], 120_000).catch(() => {})
  }
}
