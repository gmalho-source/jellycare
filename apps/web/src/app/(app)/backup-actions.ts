'use server'

import {
  BUCKET_SECRET_FIELDS,
  isBackupKind,
  mergeSealedFields,
  sealSecretFields,
  sealedFieldNames,
  splitAndValidate,
  splitAndValidateEdit,
} from '@jellycare/backups'
import { schema } from '@jellycare/db'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { getDb } from '@/lib/db'
import { assertMembership, canManage, requireUser } from '@/lib/session'

/**
 * As ações da secção «Cópias de segurança».
 *
 * Os segredos são selados aqui, com a chave **pública** do worker de
 * backups, e só o texto cifrado chega à base de dados. Ver `docs/backups.md`.
 */

export interface BackupTargetState {
  message?: string
  errors?: string[]
}

async function siteGerivel(siteId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const user = await requireUser()
  const [site] = await getDb()
    .select({ organizationId: schema.sites.organizationId })
    .from(schema.sites)
    .where(eq(schema.sites.id, siteId))
    .limit(1)
  if (!site) return { ok: false, error: 'Site não encontrado.' }
  assertMembership(user, site.organizationId)
  if (!canManage(user, site.organizationId)) {
    return { ok: false, error: 'Não tem permissão para configurar as cópias deste site.' }
  }
  return { ok: true }
}

async function alvoDoSite(targetId: string): Promise<string | null> {
  const [alvo] = await getDb()
    .select({ siteId: schema.backupTargets.siteId })
    .from(schema.backupTargets)
    .where(eq(schema.backupTargets.id, targetId))
    .limit(1)
  return alvo?.siteId ?? null
}

export async function createBackupTargetAction(
  _previous: BackupTargetState,
  formData: FormData,
): Promise<BackupTargetState> {
  const siteId = String(formData.get('siteId') ?? '')
  const kind = String(formData.get('kind') ?? '')
  const permissao = await siteGerivel(siteId)
  if (!permissao.ok) return { errors: [permissao.error] }
  if (!isBackupKind(kind)) return { errors: ['Escolha o tipo de site.'] }

  const chavePublica = process.env.JELLYCARE_BACKUP_PUBLIC_KEY
  if (!chavePublica) {
    return { errors: ['O cofre das cópias ainda não está configurado (falta JELLYCARE_BACKUP_PUBLIC_KEY no painel).'] }
  }

  const entrada: Record<string, string> = {}
  for (const [chave, valor] of formData.entries()) {
    if (typeof valor === 'string' && chave.startsWith('f_')) entrada[chave.slice(2)] = valor
  }
  const resultado = splitAndValidate(kind, entrada)
  if (!resultado.ok) return { errors: resultado.errors }

  const hora = Number(formData.get('hour') ?? 3)
  const label = String(formData.get('label') ?? '').trim() || 'Cópia diária'

  await getDb()
    .insert(schema.backupTargets)
    .values({
      siteId,
      kind,
      label,
      config: resultado.value.config,
      sealedSecrets: sealSecretFields(chavePublica, resultado.value.secrets),
      hour: Number.isInteger(hora) && hora >= 0 && hora <= 23 ? hora : 3,
      // A primeira cópia corre já, no próximo ciclo do worker: quem acabou
      // de configurar quer saber se as credenciais funcionam hoje, não amanhã.
      nextBackupAt: new Date(),
    })

  revalidatePath(`/sites/${siteId}/copias`)
  return { message: 'Guardado. A primeira cópia corre nos próximos minutos.' }
}

/**
 * Edita uma configuração: nome, hora e campos visíveis, e substitui as
 * credenciais que forem escritas de novo. As que ficarem em branco mantêm-se
 * — o painel não as consegue ler, mas, seladas campo a campo, consegue
 * selar as novas por cima sem abrir as outras (ver `mergeSealedFields`).
 *
 * O tipo não muda: um site Postgres não passa a SFTP editando. Para isso
 * remove-se e cria-se outra.
 */
export async function updateBackupTargetAction(
  _previous: BackupTargetState,
  formData: FormData,
): Promise<BackupTargetState> {
  const targetId = String(formData.get('targetId') ?? '')
  const siteId = await alvoDoSite(targetId)
  if (!siteId) return { errors: ['Configuração não encontrada.'] }
  const permissao = await siteGerivel(siteId)
  if (!permissao.ok) return { errors: [permissao.error] }

  const chavePublica = process.env.JELLYCARE_BACKUP_PUBLIC_KEY
  if (!chavePublica) {
    return { errors: ['O cofre das cópias ainda não está configurado (falta JELLYCARE_BACKUP_PUBLIC_KEY no painel).'] }
  }

  const [alvo] = await getDb()
    .select({ kind: schema.backupTargets.kind, sealedSecrets: schema.backupTargets.sealedSecrets })
    .from(schema.backupTargets)
    .where(eq(schema.backupTargets.id, targetId))
    .limit(1)
  if (!alvo || !isBackupKind(alvo.kind)) return { errors: ['Configuração não encontrada.'] }

  const entrada: Record<string, string> = {}
  for (const [chave, valor] of formData.entries()) {
    if (typeof valor === 'string' && chave.startsWith('f_')) entrada[chave.slice(2)] = valor
  }
  const resultado = splitAndValidateEdit(alvo.kind, entrada, sealedFieldNames(alvo.sealedSecrets))
  if (!resultado.ok) return { errors: resultado.errors }

  const hora = Number(formData.get('hour') ?? 3)
  const label = String(formData.get('label') ?? '').trim() || 'Cópia diária'

  await getDb()
    .update(schema.backupTargets)
    .set({
      label,
      config: resultado.value.config,
      // Sem endpoint nem nome, o bucket sai, e as chaves dele também.
      sealedSecrets: mergeSealedFields(
        chavePublica,
        alvo.sealedSecrets,
        resultado.value.secrets,
        resultado.value.config.bucketEndpoint || resultado.value.config.bucketName ? [] : BUCKET_SECRET_FIELDS,
      ),
      hour: Number.isInteger(hora) && hora >= 0 && hora <= 23 ? hora : 3,
      updatedAt: new Date(),
      // Uma cópia já, para confirmar que as credenciais novas funcionam.
      nextBackupAt: new Date(),
    })
    .where(eq(schema.backupTargets.id, targetId))

  revalidatePath(`/sites/${siteId}/copias`)
  return { message: 'Alterações guardadas. Uma cópia com a configuração nova corre nos próximos minutos.' }
}

export async function setBackupTargetEnabledAction(formData: FormData): Promise<void> {
  const targetId = String(formData.get('targetId') ?? '')
  const enabled = formData.get('enabled') === 'true'
  const siteId = await alvoDoSite(targetId)
  if (!siteId || !(await siteGerivel(siteId)).ok) return
  await getDb()
    .update(schema.backupTargets)
    .set({ enabled, updatedAt: new Date(), ...(enabled ? { nextBackupAt: new Date() } : {}) })
    .where(eq(schema.backupTargets.id, targetId))
  revalidatePath(`/sites/${siteId}/copias`)
}

export async function runBackupNowAction(formData: FormData): Promise<void> {
  const targetId = String(formData.get('targetId') ?? '')
  const siteId = await alvoDoSite(targetId)
  if (!siteId || !(await siteGerivel(siteId)).ok) return
  await getDb()
    .update(schema.backupTargets)
    .set({ nextBackupAt: new Date() })
    .where(eq(schema.backupTargets.id, targetId))
  revalidatePath(`/sites/${siteId}/copias`)
}

/**
 * Remove a configuração e o histórico. As cópias já feitas **ficam no
 * bucket**, de propósito: apagar um alvo no painel por engano não pode apagar
 * as cópias de um cliente. Ver `docs/backups.md` para as apagar de vez.
 *
 * Os problemas abertos deste alvo fecham-se aqui: nenhuma execução futura os
 * poderia fechar, e ficavam no site e no relatório para sempre. Os espelhos
 * no volume do worker saem no próximo arranque dele.
 */
export async function deleteBackupTargetAction(formData: FormData): Promise<void> {
  const targetId = String(formData.get('targetId') ?? '')
  const siteId = await alvoDoSite(targetId)
  if (!siteId || !(await siteGerivel(siteId)).ok) return
  const db = getDb()
  await db.transaction(async (tx) => {
    // O site e depois o alvo, trancados por esta ordem — a mesma do worker
    // ao gravar um resultado (ver `registarFinding` em apps/backup) e a do
    // Postgres ao apagar um site. Uma cópia que termine agora espera por esta
    // remoção, ou já gravou e o que gravou é fechado a seguir.
    await tx
      .select({ id: schema.sites.id })
      .from(schema.sites)
      .where(eq(schema.sites.id, siteId))
      .for('key share')
    await tx
      .select({ id: schema.backupTargets.id })
      .from(schema.backupTargets)
      .where(eq(schema.backupTargets.id, targetId))
      .for('update')
    await tx
      .update(schema.findings)
      .set({ state: 'resolved', resolvedAt: new Date(), occurrences: 0 })
      .where(
        and(
          eq(schema.findings.siteId, siteId),
          inArray(schema.findings.checkType, ['backup', 'backup_restore']),
          eq(schema.findings.discriminator, targetId),
          ne(schema.findings.state, 'resolved'),
        ),
      )
    await tx.delete(schema.backupTargets).where(eq(schema.backupTargets.id, targetId))
  })
  revalidatePath(`/sites/${siteId}/copias`)
  revalidatePath(`/sites/${siteId}/problemas`)
}
