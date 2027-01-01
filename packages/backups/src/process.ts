import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

/**
 * Correr um programa externo (restic, rclone, pg_dump, ssh, git).
 *
 * Os segredos vão sempre por variável de ambiente, nunca na linha de comandos:
 * os argumentos de um processo são visíveis a qualquer outro na mesma
 * máquina (`ps`), e acabam em mensagens de erro.
 *
 * O stderr guarda-se para a mensagem de erro, cortado e limpo do que pareça
 * uma credencial.
 */

export interface RunOptions {
  env?: Record<string, string>
  cwd?: string
  /** Escreve o stdout neste ficheiro em vez de o devolver. */
  stdoutFile?: string
  /**
   * Texto a escrever no stdin. É por aqui que segue um comando com segredos
   * para um servidor remoto: no stdin não aparece em `ps` de nenhum dos lados.
   */
  stdin?: string
  timeoutMs?: number
}

export interface RunResult {
  stdout: string
  stderr: string
}

export class CommandError extends Error {
  constructor(
    readonly command: string,
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(`${command} falhou (código ${code ?? 'sinal'}): ${cleanError(stderr)}`)
    this.name = 'CommandError'
  }
}

/** Tira URLs com credenciais e tokens do texto de um erro antes de o guardar. */
export function cleanError(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/(password|passwd|token|secret|key)=\S+/gi, '$1=***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-600)
}

export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      // PATH e HOME do processo, mais o que o chamador pedir. Nada mais do
      // ambiente do worker passa — em particular as chaves do repositório de
      // backups não chegam a um rclone que fala com o bucket do cliente.
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        ...options.env,
      },
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    if (options.stdin !== undefined && child.stdin) child.stdin.end(options.stdin)

    let stdout = ''
    let stderr = ''
    const ficheiro = options.stdoutFile ? createWriteStream(options.stdoutFile) : null
    if (ficheiro) child.stdout?.pipe(ficheiro)
    else child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-20_000)
    })

    const timer = options.timeoutMs
      ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
      : undefined

    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      reject(new CommandError(command, null, error.message))
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      const terminar = () => {
        if (code === 0) resolve({ stdout, stderr })
        else reject(new CommandError(command, code, stderr))
      }
      if (ficheiro) ficheiro.end(terminar)
      else terminar()
    })
  })
}
