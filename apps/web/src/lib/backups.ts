import { schema } from '@jellycare/db'
import { desc, eq, inArray } from 'drizzle-orm'
import { getDb } from './db'

/**
 * O que a secção «Cópias de segurança» mostra de um site sem WordPress.
 *
 * Nunca lê `sealed_secrets`: o painel não tem a chave para os abrir, e nem
 * os vai buscar à base de dados — o que não se lê não pode ir parar a uma
 * página por engano.
 */

export interface BackupRunView {
  id: string
  kind: string
  status: string
  startedAt: Date
  finishedAt: Date | null
  bytesAdded: number | null
  totalBytes: number | null
  fileCount: number | null
  error: string | null
  details: Record<string, unknown>
}

export interface BackupTargetView {
  id: string
  kind: string
  label: string
  enabled: boolean
  config: Record<string, string>
  hour: number
  nextBackupAt: Date | null
  nextRestoreTestAt: Date | null
  ultimaCopia: BackupRunView | null
  ultimaCopiaBoa: BackupRunView | null
  ultimoRestauro: BackupRunView | null
  recentes: BackupRunView[]
}

/** Quantas execuções por alvo se mostram no histórico. */
const HISTORICO = 14

export async function getBackupTargets(siteId: string): Promise<BackupTargetView[]> {
  const db = getDb()
  const alvos = await db
    .select({
      id: schema.backupTargets.id,
      kind: schema.backupTargets.kind,
      label: schema.backupTargets.label,
      enabled: schema.backupTargets.enabled,
      config: schema.backupTargets.config,
      hour: schema.backupTargets.hour,
      nextBackupAt: schema.backupTargets.nextBackupAt,
      nextRestoreTestAt: schema.backupTargets.nextRestoreTestAt,
    })
    .from(schema.backupTargets)
    .where(eq(schema.backupTargets.siteId, siteId))
    .orderBy(schema.backupTargets.createdAt)
  if (alvos.length === 0) return []

  const runs = await db
    .select()
    .from(schema.backupRuns)
    .where(inArray(schema.backupRuns.targetId, alvos.map((alvo) => alvo.id)))
    .orderBy(desc(schema.backupRuns.startedAt))
    .limit(alvos.length * 60)

  return alvos.map((alvo) => {
    const dele = runs.filter((run) => run.targetId === alvo.id)
    const copias = dele.filter((run) => run.kind === 'backup')
    return {
      ...alvo,
      config: alvo.config as Record<string, string>,
      ultimaCopia: copias[0] ?? null,
      ultimaCopiaBoa: copias.find((run) => run.status === 'ok') ?? null,
      ultimoRestauro: dele.find((run) => run.kind === 'restore_test' && run.status !== 'running') ?? null,
      recentes: dele.slice(0, HISTORICO),
    }
  })
}
