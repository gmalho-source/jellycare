import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../process.js'
import { ensureDir, measure, type Prepared, type RunnerContext } from './common.js'

/**
 * O utilizador que acompanha o token, conforme o serviço. Cada um tem o seu:
 * o GitHub aceita `x-access-token`, o GitLab `oauth2`, o Bitbucket
 * `x-token-auth`. Para outros servidores, `git`, que a maioria aceita com um
 * token pessoal.
 */
export function tokenUserFor(repoUrl: string): string {
  let host = ''
  try {
    host = new URL(repoUrl).hostname.toLowerCase()
  } catch {
    return 'git'
  }
  if (host === 'github.com' || host.endsWith('.github.com')) return 'x-access-token'
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return 'oauth2'
  if (host === 'bitbucket.org') return 'x-token-auth'
  return 'git'
}

/**
 * O token vai na configuração do git por variáveis de ambiente
 * (`GIT_CONFIG_COUNT`…), e não no URL nem na linha de comandos.
 */
export function gitAuthEnv(token?: string, repoUrl = 'https://github.com/'): Record<string, string> {
  const base = { GIT_TERMINAL_PROMPT: '0' }
  if (!token) return base
  const basic = Buffer.from(`${tokenUserFor(repoUrl)}:${token}`).toString('base64')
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
  const env = gitAuthEnv(ctx.secrets.token, ctx.config.repoUrl)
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
