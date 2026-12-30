import {
  isBackupKind,
  nextDailyRun,
  nextRestoreTest,
  openSecrets,
  repositoryFor,
  repositoryPassword,
  runBackup,
  runRestoreTest,
  type BackupJob,
} from '@jellycare/backups'
import type { CheckOutcome } from '@jellycare/core'
import { recordCheckRun, schema, type Database } from '@jellycare/db'
import { and, desc, eq, isNull, lt, lte, or } from 'drizzle-orm'
import { join } from 'node:path'

/**
 * As tarefas do worker de backups.
 *
 * Sem fila e sem Redis: os alvos vencidos lêem-se do Postgres. Uma cópia por
 * noite por alvo não precisa de mais, e cada comando de fila no Upstash era
 * dinheiro gasto em nada.
 *
 * Os resultados entram em dois sítios:
 *
 * - `backup_runs`, o histórico que o painel e o relatório mostram;
 * - os findings do site, pelo mesmo `recordCheckRun` das verificações: duas
 *   cópias seguidas falhadas abrem `backup_failed`, um restauro de teste
 *   falhado abre `backup_restore_failed`, e a cópia seguinte que funcione
 *   fecha-os. É assim que uma cópia parada aparece em «Problemas» e no
 *   relatório, como qualquer outro problema do site.
 */

export interface BackupDeps {
  db: Database
  privateKey: string
  masterKey: string
  repository: {
    endpoint?: string
    bucket?: string
    accessKeyId?: string
    secretAccessKey?: string
    /** Só nos testes e em desenvolvimento: um repositório numa pasta local. */
    localPath?: string
  }
  /** Volume onde vivem os espelhos (`/data` no Fly). */
  workRoot: string
  now?: () => Date
  /** Ver `BackupJob.filesSourceOverride`. Só nos testes. */
  filesSourceOverride?: string
}

export const BACKUP_CHECK_TYPE = 'backup'
export const RESTORE_CHECK_TYPE = 'backup_restore'

/** Mais do que isto em `running` é um worker que morreu a meio. */
const RUN_STALE_MS = 8 * 60 * 60_000

type Target = typeof schema.backupTargets.$inferSelect

function jobFor(deps: BackupDeps, target: Target): BackupJob {
  if (!isBackupKind(target.kind)) throw new Error(`Tipo de cópia desconhecido: ${target.kind}`)
  return {
    targetId: target.id,
    siteId: target.siteId,
    kind: target.kind,
    config: target.config as Record<string, string>,
    secrets: openSecrets(deps.privateKey, target.sealedSecrets),
    location: repositoryFor(deps.repository, target.siteId, target.id),
    repositoryPassword: repositoryPassword(deps.masterKey, target.id),
    workDir: join(deps.workRoot, target.id),
    ...(deps.filesSourceOverride ? { filesSourceOverride: deps.filesSourceOverride } : {}),
  }
}

function mensagem(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000)
}

/** No arranque: o que ficou em `running` de um worker anterior passa a falhado. */
export async function failStaleRuns(deps: BackupDeps): Promise<number> {
  const now = deps.now?.() ?? new Date()
  const linhas = await deps.db
    .update(schema.backupRuns)
    .set({ status: 'failed', finishedAt: now, error: 'O worker parou a meio desta tarefa.' })
    .where(
      and(
        eq(schema.backupRuns.status, 'running'),
        lt(schema.backupRuns.startedAt, new Date(now.getTime() - RUN_STALE_MS)),
      ),
    )
    .returning({ id: schema.backupRuns.id })
  return linhas.length
}

async function registarFinding(
  deps: BackupDeps,
  target: Target,
  checkType: string,
  outcome: CheckOutcome,
  confirmationsRequired: number,
  startedAt: Date,
) {
  await recordCheckRun(deps.db, {
    siteId: target.siteId,
    checkType,
    outcome,
    confirmationsRequired,
    region: 'backup',
    startedAt,
    now: deps.now?.() ?? new Date(),
  })
}

export type StepResult = { target: string; kind: 'backup' | 'restore_test'; status: 'ok' | 'failed' } | null

/** Corre a cópia de um alvo vencido, se houver. Uma de cada vez. */
export async function runDueBackup(deps: BackupDeps): Promise<StepResult> {
  const now = deps.now?.() ?? new Date()
  const [target] = await deps.db
    .select()
    .from(schema.backupTargets)
    .where(
      and(
        eq(schema.backupTargets.enabled, true),
        or(isNull(schema.backupTargets.nextBackupAt), lte(schema.backupTargets.nextBackupAt, now)),
      ),
    )
    .orderBy(schema.backupTargets.nextBackupAt)
    .limit(1)
  if (!target) return null

  // A próxima data grava-se antes de começar: uma cópia que rebente o
  // processo não fica a ser tentada em ciclo.
  await deps.db
    .update(schema.backupTargets)
    .set({ nextBackupAt: nextDailyRun(target.hour, now) })
    .where(eq(schema.backupTargets.id, target.id))

  const [linha] = await deps.db
    .insert(schema.backupRuns)
    .values({ targetId: target.id, siteId: target.siteId, kind: 'backup', status: 'running', startedAt: now })
    .returning({ id: schema.backupRuns.id })
  const runId = linha!.id
  const inicio = Date.now()

  try {
    const resultado = await runBackup(jobFor(deps, target))
    const fim = deps.now?.() ?? new Date()
    await deps.db
      .update(schema.backupRuns)
      .set({
        status: 'ok',
        finishedAt: fim,
        snapshotId: resultado.snapshotId,
        bytesAdded: resultado.bytesAdded,
        totalBytes: resultado.totalBytes,
        fileCount: resultado.fileCount,
        details: { parts: resultado.parts },
      })
      .where(eq(schema.backupRuns.id, runId))
    if (!target.nextRestoreTestAt) {
      await deps.db
        .update(schema.backupTargets)
        .set({ nextRestoreTestAt: nextRestoreTest(fim, true) })
        .where(eq(schema.backupTargets.id, target.id))
    }
    await registarFinding(deps, target, BACKUP_CHECK_TYPE, {
      status: 'ok',
      findings: [],
      metrics: { bytesAdded: resultado.bytesAdded, totalBytes: resultado.totalBytes },
      durationMs: Date.now() - inicio,
    }, 2, now)
    return { target: target.id, kind: 'backup', status: 'ok' }
  } catch (error) {
    const erro = mensagem(error)
    await deps.db
      .update(schema.backupRuns)
      .set({ status: 'failed', finishedAt: deps.now?.() ?? new Date(), error: erro })
      .where(eq(schema.backupRuns.id, runId))
    // Um run «ok» com o finding: a verificação correu e observou a falha.
    // Um run falhado não abriria nem fecharia nada.
    await registarFinding(deps, target, BACKUP_CHECK_TYPE, {
      status: 'ok',
      findings: [
        {
          code: 'backup_failed',
          discriminator: target.id,
          severity: 'high',
          title: `A cópia de segurança «${target.label}» falhou`,
          detail: erro,
          evidence: { targetId: target.id, kind: target.kind },
        },
      ],
      metrics: {},
      durationMs: Date.now() - inicio,
    }, 2, now)
    return { target: target.id, kind: 'backup', status: 'failed' }
  }
}

/** Corre o restauro de teste de um alvo vencido, se houver. */
export async function runDueRestoreTest(deps: BackupDeps): Promise<StepResult> {
  const now = deps.now?.() ?? new Date()
  const [target] = await deps.db
    .select()
    .from(schema.backupTargets)
    .where(and(eq(schema.backupTargets.enabled, true), lte(schema.backupTargets.nextRestoreTestAt, now)))
    .orderBy(schema.backupTargets.nextRestoreTestAt)
    .limit(1)
  if (!target) return null

  await deps.db
    .update(schema.backupTargets)
    .set({ nextRestoreTestAt: nextRestoreTest(now) })
    .where(eq(schema.backupTargets.id, target.id))

  // O número de ficheiros da última cópia boa, para conferir o restauro.
  const [ultima] = await deps.db
    .select({ details: schema.backupRuns.details })
    .from(schema.backupRuns)
    .where(and(eq(schema.backupRuns.targetId, target.id), eq(schema.backupRuns.kind, 'backup'), eq(schema.backupRuns.status, 'ok')))
    .orderBy(desc(schema.backupRuns.startedAt))
    .limit(1)
  const partes = (ultima?.details.parts ?? []) as { name: string; files: number }[]
  const ficheiros = partes.find((p) => p.name === 'files')?.files

  const [linha] = await deps.db
    .insert(schema.backupRuns)
    .values({ targetId: target.id, siteId: target.siteId, kind: 'restore_test', status: 'running', startedAt: now })
    .returning({ id: schema.backupRuns.id })
  const runId = linha!.id
  const inicio = Date.now()

  let erro: string | null = null
  let detalhes: Record<string, unknown> = {}
  try {
    const resultado = await runRestoreTest(jobFor(deps, target), ficheiros === undefined ? {} : { fileCount: ficheiros })
    detalhes = { ...resultado }
    const falhas = resultado.checks.filter((c) => !c.ok)
    if (falhas.length > 0) erro = falhas.map((c) => c.detail).join(' ')
    await deps.db
      .update(schema.backupRuns)
      .set({
        status: erro ? 'failed' : 'ok',
        finishedAt: deps.now?.() ?? new Date(),
        snapshotId: resultado.snapshotId,
        fileCount: resultado.restoredFiles,
        totalBytes: resultado.restoredBytes,
        error: erro,
        details: detalhes,
      })
      .where(eq(schema.backupRuns.id, runId))
  } catch (error) {
    erro = mensagem(error)
    await deps.db
      .update(schema.backupRuns)
      .set({ status: 'failed', finishedAt: deps.now?.() ?? new Date(), error: erro })
      .where(eq(schema.backupRuns.id, runId))
  }

  await registarFinding(deps, target, RESTORE_CHECK_TYPE, {
    status: 'ok',
    findings: erro
      ? [
          {
            code: 'backup_restore_failed',
            discriminator: target.id,
            severity: 'high',
            title: `O restauro de teste de «${target.label}» falhou`,
            detail: erro,
            evidence: { targetId: target.id, kind: target.kind },
          },
        ]
      : [],
    metrics: {},
    durationMs: Date.now() - inicio,
  }, 1, now)

  return { target: target.id, kind: 'restore_test', status: erro ? 'failed' : 'ok' }
}
