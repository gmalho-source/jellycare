import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../process.js'
import { sftpRemoteEnv } from '../rclone.js'
import {
  MYSQL_DUMP_COMPLETE,
  assertDumpComplete,
  ensureDir,
  measure,
  type Prepared,
  type RunnerContext,
} from './common.js'

/** Aspas simples de shell: o único carácter que precisa de tratamento é a própria aspa. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * O script que corre no servidor do cliente. Vai pelo stdin do ssh, com a
 * password do MySQL em `MYSQL_PWD`: não aparece na linha de comandos nem de
 * cá nem de lá.
 */
export function mysqldumpScript(database: string, user: string, password: string): string {
  return [
    `export MYSQL_PWD=${shellQuote(password)}`,
    `exec mysqldump --single-transaction --quick --no-tablespaces --routines --triggers --user=${shellQuote(user)} ${shellQuote(database)}`,
    '',
  ].join('\n')
}

/**
 * Confiança na primeira ligação: a chave do servidor é registada na primeira
 * cópia e exigida a partir daí. Se mudar — servidor trocado, ou alguém no
 * meio —, a cópia falha em vez de entregar a password a quem não deve.
 */
async function ensureKnownHosts(file: string, host: string, port: string): Promise<void> {
  if (existsSync(file)) return
  const { stdout } = await run('ssh-keyscan', ['-p', port, '-T', '20', host], { timeoutMs: 60_000 })
  if (!stdout.trim()) throw new Error(`Não foi possível obter a chave SSH de ${host}.`)
  await writeFile(file, stdout, { mode: 0o600 })
}

export async function prepareSftpMysql(ctx: RunnerContext): Promise<Prepared> {
  const stageDir = await ensureDir(join(ctx.workDir, 'stage'))
  const parts: Prepared['parts'] = []
  const host = ctx.config.host ?? ''
  const port = ctx.config.port || '22'
  const user = ctx.config.username ?? ''
  const knownHosts = join(ctx.workDir, 'known_hosts')

  if (!ctx.filesSourceOverride) await ensureKnownHosts(knownHosts, host, port)

  const filesDir = await ensureDir(join(stageDir, 'files'))
  // O caminho vai tal como foi escrito: no rclone, `src:/home/u/site` é
  // absoluto no servidor e `src:public_html` é relativo à pasta do
  // utilizador. Tirar a barra trocava um pelo outro.
  const origem = ctx.filesSourceOverride ?? `src:${ctx.config.remotePath ?? ''}`
  const env = ctx.filesSourceOverride
    ? {}
    : sftpRemoteEnv('src', {
        host,
        port,
        user,
        password: ctx.secrets.password,
        privateKey: ctx.secrets.privateKey,
        knownHostsFile: knownHosts,
      })
  // Poucas ligações em paralelo: é um alojamento partilhado, e muitos
  // limitam ou banem quem abre muitas sessões SFTP ao mesmo tempo.
  await run('rclone', ['sync', origem, filesDir, '--transfers', '2', '--checkers', '4'], {
    env,
    timeoutMs: 4 * 60 * 60_000,
  })
  parts.push({ name: 'files', ...(await measure(filesDir)) })

  if (ctx.config.mysqlDatabase && !ctx.filesSourceOverride) {
    const dbDir = await ensureDir(join(stageDir, 'database'))
    const dump = join(dbDir, 'database.sql')
    const temp = await mkdtemp(join(tmpdir(), 'jellycare-ssh-'))
    try {
      const args = [
        '-p', port,
        '-o', `UserKnownHostsFile=${knownHosts}`,
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ConnectTimeout=30',
      ]
      const sshEnv: Record<string, string> = {}
      let comando = 'ssh'
      if (ctx.secrets.privateKey) {
        const keyFile = join(temp, 'key')
        await writeFile(keyFile, ctx.secrets.privateKey, { mode: 0o600 })
        await chmod(keyFile, 0o600)
        args.push('-i', keyFile, '-o', 'BatchMode=yes')
      } else {
        // sshpass lê a password de SSHPASS, e não da linha de comandos.
        comando = 'sshpass'
        args.unshift('-e', 'ssh')
        sshEnv.SSHPASS = ctx.secrets.password ?? ''
      }
      args.push(`${user}@${host}`, 'sh -s')
      await run(comando, args, {
        env: sshEnv,
        stdin: mysqldumpScript(ctx.config.mysqlDatabase, ctx.secrets.mysqlUser ?? '', ctx.secrets.mysqlPassword ?? ''),
        stdoutFile: dump,
        timeoutMs: 2 * 60 * 60_000,
      })
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    await assertDumpComplete(dump, MYSQL_DUMP_COMPLETE, 'MySQL')
    parts.push({ name: 'database', ...(await measure(dbDir)) })
  }

  return { stageDir, parts }
}
