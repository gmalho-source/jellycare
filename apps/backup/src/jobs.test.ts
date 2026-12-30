import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateBackupKeyPair, sealSecrets } from '@jellycare/backups'
import { createDatabase, schema } from '@jellycare/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { failStaleRuns, runDueBackup, runDueRestoreTest, type BackupDeps } from './jobs.js'

function tem(comando: string): boolean {
  try {
    execFileSync(comando, ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const url = process.env.TEST_DATABASE_URL
const pronto = Boolean(url) && tem('restic') && tem('git')

describe.skipIf(!pronto)('worker de backups', () => {
  const { db, close } = createDatabase({ url: url ?? '' })
  const chaves = generateBackupKeyPair()
  const base = mkdtempSync(join(tmpdir(), 'jellycare-backup-worker-'))
  const repo = join(base, 'origem')
  let organizationId = ''
  let siteId = ''
  let agora = new Date('2026-12-30T03:05:00Z')

  const deps = (): BackupDeps => ({
    db,
    privateKey: chaves.privateKey,
    masterKey: 'mestra-de-teste',
    repository: { localPath: join(base, 'repos') },
    workRoot: join(base, 'work'),
    now: () => agora,
    filesSourceOverride: repo,
  })

  beforeAll(async () => {
    mkdirSync(repo)
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'um')

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: 'Org backups', slug: `org-backups-${Date.now()}` })
      .returning({ id: schema.organizations.id })
    organizationId = org!.id
    const [site] = await db
      .insert(schema.sites)
      .values({ organizationId, label: 'Site estático', url: 'https://estatico.pt', hostname: 'estatico.pt', state: 'active' })
      .returning({ id: schema.sites.id })
    siteId = site!.id
  })

  afterAll(async () => {
    if (organizationId) await db.delete(schema.organizations).where(eq(schema.organizations.id, organizationId))
    await close()
  })

  it('copia um alvo vencido, agenda o restauro, e o restauro confere', async () => {
    const [alvo] = await db
      .insert(schema.backupTargets)
      .values({
        siteId,
        kind: 'git',
        label: 'Repositório',
        config: { repoUrl: 'https://exemplo.pt/r.git' },
        sealedSecrets: sealSecrets(chaves.publicKey, { token: 'ghp_teste' }),
      })
      .returning()

    const copia = await runDueBackup(deps())
    expect(copia).toEqual({ target: alvo!.id, kind: 'backup', status: 'ok' })

    const [depois] = await db.select().from(schema.backupTargets).where(eq(schema.backupTargets.id, alvo!.id))
    // Às 3h de Lisboa do dia seguinte, e o primeiro restauro um dia depois.
    expect(depois!.nextBackupAt?.toISOString()).toBe('2026-12-31T03:00:00.000Z')
    expect(depois!.nextRestoreTestAt?.toISOString()).toBe('2026-12-31T03:05:00.000Z')

    // Nada mais vencido agora.
    expect(await runDueBackup(deps())).toBeNull()
    expect(await runDueRestoreTest(deps())).toBeNull()

    agora = new Date('2026-12-31T03:06:00Z')
    expect((await runDueBackup(deps()))?.status).toBe('ok')
    const teste = await runDueRestoreTest(deps())
    expect(teste?.status).toBe('ok')

    const runs = await db.select().from(schema.backupRuns).where(eq(schema.backupRuns.targetId, alvo!.id))
    expect(runs.map((r) => `${r.kind}:${r.status}`).sort()).toEqual(['backup:ok', 'backup:ok', 'restore_test:ok'])
    expect(runs.find((r) => r.kind === 'restore_test')?.details).toMatchObject({
      checks: expect.arrayContaining([expect.objectContaining({ name: 'repository', ok: true })]),
    })

    await db.delete(schema.backupTargets).where(eq(schema.backupTargets.id, alvo!.id))
  }, 120_000)

  it('duas cópias seguidas falhadas abrem o problema, e uma boa fecha-o', async () => {
    agora = new Date('2027-01-05T03:05:00Z')
    const [alvo] = await db
      .insert(schema.backupTargets)
      .values({
        siteId,
        kind: 'postgres_bucket',
        label: 'Base de dados',
        config: {},
        sealedSecrets: sealSecrets(chaves.publicKey, { databaseUrl: 'postgres://x:y@127.0.0.1:1/nada' }),
      })
      .returning()

    const semOrigem = { ...deps(), filesSourceOverride: undefined }
    expect((await runDueBackup(semOrigem))?.status).toBe('failed')
    let [finding] = await db.select().from(schema.findings).where(eq(schema.findings.siteId, siteId))
    expect(finding?.code).toBe('backup_failed')
    expect(finding?.state).toBe('pending')

    agora = new Date('2027-01-06T03:05:00Z')
    expect((await runDueBackup(semOrigem))?.status).toBe('failed')
    ;[finding] = await db.select().from(schema.findings).where(eq(schema.findings.siteId, siteId))
    expect(finding?.state).toBe('open')
    // A mensagem guardada não leva a password do URL.
    const [run] = await db.select().from(schema.backupRuns).where(eq(schema.backupRuns.targetId, alvo!.id)).limit(1)
    expect(run?.error).not.toContain('x:y@')

    // Credencial corrigida: a cópia seguinte fecha o problema.
    await db
      .update(schema.backupTargets)
      .set({ sealedSecrets: sealSecrets(chaves.publicKey, { databaseUrl: url! }), nextBackupAt: agora })
      .where(eq(schema.backupTargets.id, alvo!.id))
    expect((await runDueBackup(semOrigem))?.status).toBe('ok')
    ;[finding] = await db.select().from(schema.findings).where(eq(schema.findings.siteId, siteId))
    expect(finding?.state).toBe('resolved')
  }, 120_000)

  it('uma tarefa que ficou a meio passa a falhada no arranque', async () => {
    const [alvo] = await db
      .insert(schema.backupTargets)
      .values({ siteId, kind: 'git', label: 'x', config: {}, sealedSecrets: 'v1.a.b.c.d', enabled: false })
      .returning()
    await db.insert(schema.backupRuns).values({
      targetId: alvo!.id, siteId, kind: 'backup', status: 'running', startedAt: new Date(agora.getTime() - 9 * 3600_000),
    })
    expect(await failStaleRuns(deps())).toBe(1)
  })
})
