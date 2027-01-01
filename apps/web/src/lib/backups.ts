import { schema } from '@jellycare/db'
import { and, desc, eq, ne } from 'drizzle-orm'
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

  // Por alvo, e não uma janela partilhada: um alvo em pausa, com as últimas
  // execuções antigas, não pode aparecer como «nunca copiado» só porque os
  // outros correram muitas vezes depois dele. Poucos alvos por site, poucas
  // consultas.
  return Promise.all(
    alvos.map(async (alvo) => {
      const doAlvo = eq(schema.backupRuns.targetId, alvo.id)
      const recentes = desc(schema.backupRuns.startedAt)
      const [historico, [ultimaCopia], [ultimaCopiaBoa], [ultimoRestauro]] = await Promise.all([
        db.select().from(schema.backupRuns).where(doAlvo).orderBy(recentes).limit(HISTORICO),
        db.select().from(schema.backupRuns)
          .where(and(doAlvo, eq(schema.backupRuns.kind, 'backup')))
          .orderBy(recentes).limit(1),
        db.select().from(schema.backupRuns)
          .where(and(doAlvo, eq(schema.backupRuns.kind, 'backup'), eq(schema.backupRuns.status, 'ok')))
          .orderBy(recentes).limit(1),
        db.select().from(schema.backupRuns)
          .where(and(doAlvo, eq(schema.backupRuns.kind, 'restore_test'), ne(schema.backupRuns.status, 'running')))
          .orderBy(recentes).limit(1),
      ])
      return {
        ...alvo,
        config: alvo.config as Record<string, string>,
        ultimaCopia: ultimaCopia ?? null,
        ultimaCopiaBoa: ultimaCopiaBoa ?? null,
        ultimoRestauro: ultimoRestauro ?? null,
        recentes: historico,
      }
    }),
  )
}
