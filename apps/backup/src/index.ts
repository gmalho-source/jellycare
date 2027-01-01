import { createDatabase } from '@jellycare/db'
import { cleanOrphanWorkDirs, failStaleRuns, runDueBackup, runDueRestoreTest, type BackupDeps } from './jobs.js'

/**
 * O worker de backups. Ver `docs/backups.md`.
 *
 * Uma máquina à parte do worker das verificações, de propósito: as cópias
 * leem e escrevem gigabytes, e não podem atrasar a monitorização; e as
 * credenciais dos clientes (a chave privada do cofre) só existem aqui.
 *
 * Faz uma tarefa de cada vez, em sequência. Cópias em paralelo poupavam
 * pouco tempo de madrugada e somavam carga nos servidores dos clientes.
 */

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Variável de ambiente em falta: ${name}`)
  return value
}

const INTERVALO_MS = 5 * 60_000

async function main(): Promise<void> {
  const { db } = createDatabase({ url: required('DATABASE_URL') })
  const deps: BackupDeps = {
    db,
    privateKey: required('JELLYCARE_BACKUP_PRIVATE_KEY'),
    masterKey: required('JELLYCARE_BACKUP_REPO_KEY'),
    repository: {
      endpoint: required('JELLYCARE_BACKUP_S3_ENDPOINT'),
      bucket: required('JELLYCARE_BACKUP_S3_BUCKET'),
      accessKeyId: required('JELLYCARE_BACKUP_S3_ACCESS_KEY_ID'),
      secretAccessKey: required('JELLYCARE_BACKUP_S3_SECRET_ACCESS_KEY'),
    },
    workRoot: process.env.JELLYCARE_BACKUP_WORKDIR ?? '/data/backups',
  }

  const presos = await failStaleRuns(deps)
  if (presos > 0) console.warn(`${presos} tarefas que ficaram a meio passaram a falhadas.`)
  const orfaos = await cleanOrphanWorkDirs(deps)
  if (orfaos.length > 0) console.info(`Espelhos de ${orfaos.length} alvos removidos apagados do volume.`)
  console.info('Worker de backups Jellycare a correr.')

  let parar = false
  const ciclo = async () => {
    while (!parar) {
      try {
        // Cópias primeiro, até não haver nenhuma vencida; depois um restauro.
        const copia = await runDueBackup(deps)
        if (copia) {
          console.info(`[backup] ${copia.target}: ${copia.status === 'ok' ? 'concluída' : 'falhou'}.`)
          continue
        }
        const teste = await runDueRestoreTest(deps)
        if (teste) {
          console.info(`[restauro] ${teste.target}: ${teste.status === 'ok' ? 'verificado' : 'falhou'}.`)
          continue
        }
      } catch (error) {
        console.error('Falha no ciclo de backups:', error instanceof Error ? error.message : error)
      }
      await new Promise((resolve) => setTimeout(resolve, INTERVALO_MS))
    }
  }

  const fazer = ciclo()
  const encerrar = async (signal: string) => {
    console.info(`${signal} recebido, a encerrar depois da tarefa em curso.`)
    parar = true
    // O Fly dá alguns segundos; uma cópia a meio fica `running` e é marcada
    // como falhada no próximo arranque. A cópia seguinte refaz o trabalho.
    setTimeout(() => process.exit(0), 5_000).unref()
    await fazer
    process.exit(0)
  }
  process.on('SIGTERM', () => void encerrar('SIGTERM'))
  process.on('SIGINT', () => void encerrar('SIGINT'))
}

main().catch((error) => {
  console.error('O worker de backups não conseguiu arrancar:', error)
  process.exit(1)
})
