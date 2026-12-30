import { join } from 'node:path'
import { run } from '../process.js'
import { s3RemoteEnv } from '../rclone.js'
import {
  POSTGRES_DUMP_COMPLETE,
  assertDumpComplete,
  ensureDir,
  measure,
  type Prepared,
  type RunnerContext,
} from './common.js'

/**
 * O URL da base de dados vira variáveis do libpq (`PGHOST`, `PGPASSWORD`…)
 * em vez de ir na linha de comandos do `pg_dump`, onde a password ficaria
 * visível a qualquer processo da máquina.
 */
export function libpqEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl)
  const env: Record<string, string> = {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGCONNECT_TIMEOUT: '30',
  }
  const sslmode = url.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode
  return env
}

export async function preparePostgresBucket(ctx: RunnerContext): Promise<Prepared> {
  const stageDir = await ensureDir(join(ctx.workDir, 'stage'))
  const parts: Prepared['parts'] = []

  // SQL simples e não o formato comprimido do pg_dump: duas noites seguidas
  // diferem em poucas linhas, e o restic só guarda essas. Um dump comprimido
  // muda inteiro a cada noite e seria guardado inteiro outra vez.
  const dbDir = await ensureDir(join(stageDir, 'database'))
  const dump = join(dbDir, 'database.sql')
  await run(
    'pg_dump',
    ['--no-owner', '--no-privileges', '--format=plain', '--file', dump],
    { env: libpqEnv(ctx.secrets.databaseUrl ?? ''), timeoutMs: 2 * 60 * 60_000 },
  )
  await assertDumpComplete(dump, POSTGRES_DUMP_COMPLETE, 'Postgres')
  parts.push({ name: 'database', ...(await measure(dbDir)) })

  const temBucket = Boolean(ctx.config.bucketName) || ctx.filesSourceOverride
  if (temBucket) {
    const filesDir = await ensureDir(join(stageDir, 'files'))
    const origem =
      ctx.filesSourceOverride ??
      `src:${ctx.config.bucketName}${ctx.config.bucketPrefix ? `/${ctx.config.bucketPrefix.replace(/^\/+/, '')}` : ''}`
    const env = ctx.filesSourceOverride
      ? {}
      : s3RemoteEnv('src', {
          endpoint: ctx.config.bucketEndpoint ?? '',
          accessKeyId: ctx.secrets.bucketAccessKeyId ?? '',
          secretAccessKey: ctx.secrets.bucketSecretAccessKey ?? '',
          region: ctx.config.bucketRegion,
        })
    // `sync` espelha: o que foi apagado no bucket sai do espelho, mas
    // continua nos snapshots anteriores — é para isso que eles existem.
    await run('rclone', ['sync', origem, filesDir, '--fast-list', '--transfers', '8'], {
      env,
      timeoutMs: 4 * 60 * 60_000,
    })
    parts.push({ name: 'files', ...(await measure(filesDir)) })
  }

  return { stageDir, parts }
}
