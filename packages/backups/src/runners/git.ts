import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../process.js'
import { ensureDir, measure, type Prepared, type RunnerContext } from './common.js'

/**
 * O token vai na configuração do git por variáveis de ambiente
 * (`GIT_CONFIG_COUNT`…), e não no URL nem na linha de comandos.
 */
export function gitAuthEnv(token?: string): Record<string, string> {
  const base = { GIT_TERMINAL_PROMPT: '0' }
  if (!token) return base
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    ...base,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  }
}

/**
 * Um espelho no volume, atualizado a cada noite, e um *bundle* — o
 * repositório inteiro, todos os ramos e etiquetas, num só ficheiro — que é o
 * que entra no snapshot. Um ficheiro só restaura-se e verifica-se com um
 * comando (`git bundle verify`), em vez de milhares de objetos soltos.
 */
export async function prepareGit(ctx: RunnerContext): Promise<Prepared> {
  const stageDir = await ensureDir(join(ctx.workDir, 'stage'))
  const repoDir = await ensureDir(join(stageDir, 'repository'))
  const mirror = join(ctx.workDir, 'mirror.git')
  const env = gitAuthEnv(ctx.secrets.token)
  const url = ctx.filesSourceOverride ?? ctx.config.repoUrl ?? ''

  if (existsSync(mirror)) {
    await run('git', ['-C', mirror, 'remote', 'update', '--prune'], { env, timeoutMs: 60 * 60_000 })
  } else {
    await run('git', ['clone', '--mirror', url, mirror], { env, timeoutMs: 60 * 60_000 })
  }

  const bundle = join(repoDir, 'repository.bundle')
  await run('git', ['-C', mirror, 'bundle', 'create', bundle, '--all'], { timeoutMs: 60 * 60_000 })
  return { stageDir, parts: [{ name: 'repository', ...(await measure(repoDir)) }] }
}
