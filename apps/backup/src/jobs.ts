import {
  isBackupKind,
  nextDailyRun,
  nextRestoreTest,
  openSecrets,
  removeWorkDir,
  repositoryFor,
  repositoryPassword,
  runBackup,
  runRestoreTest,
  type BackupJob,
} from '@jellycare/backups'
import type { CheckOutcome } from '@jellycare/core'
import { recordCheckRun, schema, type Database } from '@jellycare/db'
import { and, desc, eq, isNull, lte, or } from 'drizzle-orm'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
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
 *   cópias seguidas falhadas abrem `backup_failed`, que a cópia seguinte bem
 *   feita fecha; um restauro de teste falhado abre `backup_restore_failed`,
 *   que só um restauro de teste bem feito fecha — repetido no dia seguinte,
 *   e não ao fim de um mês. É assim que uma cópia parada aparece em
 *   «Problemas» e no relatório, como qualquer outro problema do site.
 *
 * Cada finding pertence ao seu alvo (`evidence.region` e a «região» do run
 * são o id do alvo; ver `findingRegion` em `@jellycare/core`). Sem isso, a
 * cópia bem feita de um alvo fechava o problema de outro alvo do mesmo site.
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

/** Um restauro de teste falhado repete-se ao fim de um dia, até passar. */
const RESTORE_RETRY_MS = 24 * 60 * 60_000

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
    // O restauro de teste vai para o volume e não para o /tmp do disco da
    // máquina, que é pequeno: um site grande enchia-o e o restauro falhava
    // por falta de espaço, com uma cópia perfeitamente boa.
    scratchDir: join(deps.workRoot, '_restauros'),
    ...(deps.filesSourceOverride ? { filesSourceOverride: deps.filesSourceOverride } : {}),
  }
}

function mensagem(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000)
}

/**
 * No arranque: tudo o que ficou em `running` passa a falhado.
 *
 * Há um só worker de backups e ele faz uma tarefa de cada vez, por isso, ao
 * arrancar, nenhuma tarefa pode estar a correr de verdade — mesmo uma que
 * tenha começado há dois minutos, antes de um deploy.
 */
export async function failStaleRuns(deps: BackupDeps): Promise<number> {
  const now = deps.now?.() ?? new Date()
  const linhas = await deps.db
    .update(schema.backupRuns)
    .set({ status: 'failed', finishedAt: now, error: 'O worker parou a meio desta tarefa.' })
    .where(eq(schema.backupRuns.status, 'running'))
    .returning({ id: schema.backupRuns.id })
  return linhas.length
}

/**
 * Apaga do volume os espelhos de alvos que já não existem.
 *
 * O painel remove o alvo da base de dados mas não chega ao volume do worker;
 * é aqui, no arranque, que os espelhos órfãos saem, com os restos de
 * restauros de teste interrompidos. As cópias no bucket
 * ficam (ver `docs/backups.md`).
 */
export async function cleanOrphanWorkDirs(deps: BackupDeps): Promise<string[]> {
  if (!existsSync(deps.workRoot)) return []
  // Restauros de teste interrompidos a meio deixam a cópia restaurada aqui.
  // No arranque nenhum restauro está a correr (há um só worker), por isso a
  // pasta pode ir inteira.
  await rm(join(deps.workRoot, '_restauros'), { recursive: true, force: true })
  const alvos = new Set(
    (await deps.db.select({ id: schema.backupTargets.id }).from(schema.backupTargets)).map((a) => a.id),
  )
  const apagados: string[] = []
  for (const entrada of await readdir(deps.workRoot, { withFileTypes: true })) {
    if (!entrada.isDirectory() || entrada.name.startsWith('_') || alvos.has(entrada.name)) continue
    if (!/^[0-9a-f-]{36}$/.test(entrada.name)) continue
    await removeWorkDir(join(deps.workRoot, entrada.name))
    apagados.push(entrada.name)
  }
  return apagados
}

/**
 * Grava o resultado nos findings do site — se o alvo ainda existir.
 *
 * Uma cópia pode durar horas, e alguém pode remover o alvo no painel
 * entretanto. A remoção fecha os problemas dele; gravar um resultado depois
 * disso reabria-os, sem nenhuma execução futura que os voltasse a fechar.
 *
 * A verificação e a escrita estão na mesma transação, com a linha do alvo
 * trancada (`FOR UPDATE`): uma remoção que chegue a meio espera pelo fim
 * desta escrita e fecha o que ela gravou, ou chegou antes e aqui já não há
 * alvo. Tranca-se sempre o site e depois o alvo, a mesma ordem da remoção de
 * um alvo no painel e da remoção de um site, para nunca se bloquearem.
 *
 * Devolve `false` quando o alvo já não existe.
 */
async function registarFinding(
  deps: BackupDeps,
  target: Target,
  checkType: string,
  outcome: CheckOutcome,
  confirmationsRequired: number,
  startedAt: Date,
): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    // Primeiro o site, depois o alvo — a ordem em que o Postgres os tranca
    // quando um site é apagado (o site, e em cascata os alvos). Na ordem
    // inversa, gravar aqui enquanto alguém apaga o site deixava as duas
    // transações à espera uma da outra.
    const [site] = await tx
      .select({ id: schema.sites.id })
      .from(schema.sites)
      .where(eq(schema.sites.id, target.siteId))
      .for('key share')
    if (!site) return false
    const [alvo] = await tx
      .select({ id: schema.backupTargets.id })
      .from(schema.backupTargets)
      .where(eq(schema.backupTargets.id, target.id))
      .for('update')
    if (!alvo) return false
    await recordCheckRun(tx as unknown as Database, {
      siteId: target.siteId,
      checkType,
      outcome,
      confirmationsRequired,
      // O dono dos findings é o alvo: ver o comentário do topo.
      region: target.id,
      startedAt,
      now: deps.now?.() ?? new Date(),
    })
    return true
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

  let resultado: Awaited<ReturnType<typeof runBackup>>
  try {
    resultado = await runBackup(jobFor(deps, target))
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
          evidence: { targetId: target.id, kind: target.kind, region: target.id },
        },
      ],
      metrics: {},
      durationMs: Date.now() - inicio,
    }, 2, now)
    return { target: target.id, kind: 'backup', status: 'failed' }
  }

  // Fora do try de propósito: a cópia está feita e registada como boa. Uma
  // falha a gravar o finding (um bloqueio com a remoção do site, por
  // exemplo) não a pode reescrever como falhada nem abrir `backup_failed`.
  try {
    await registarFinding(deps, target, BACKUP_CHECK_TYPE, {
      status: 'ok',
      findings: [],
      metrics: { bytesAdded: resultado.bytesAdded, totalBytes: resultado.totalBytes },
      durationMs: Date.now() - inicio,
    }, 2, now)
  } catch (error) {
    console.warn(`[backup] ${target.id}: cópia feita, mas o estado do problema não foi atualizado:`, mensagem(error))
  }
  return { target: target.id, kind: 'backup', status: 'ok' }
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

  // Antes de começar, a próxima tentativa fica para amanhã, e só um restauro
  // bem feito a empurra para daqui a um mês. Um restauro interrompido a meio
  // (deploy, máquina reiniciada) repete-se no dia seguinte em vez de ficar
  // um mês sem verificação.
  await deps.db
    .update(schema.backupTargets)
    .set({ nextRestoreTestAt: new Date(now.getTime() + RESTORE_RETRY_MS) })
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

  if (!erro) {
    // Verificado: o próximo restauro de teste é daqui a um mês. Um falhado
    // fica com a data de amanhã, gravada antes de começar.
    await deps.db
      .update(schema.backupTargets)
      .set({ nextRestoreTestAt: nextRestoreTest(now) })
      .where(eq(schema.backupTargets.id, target.id))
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
            evidence: { targetId: target.id, kind: target.kind, region: target.id },
          },
        ]
      : [],
    metrics: {},
    durationMs: Date.now() - inicio,
  }, 1, now)

  return { target: target.id, kind: 'restore_test', status: erro ? 'failed' : 'ok' }
}
