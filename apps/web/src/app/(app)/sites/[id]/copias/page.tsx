import { BACKUP_KINDS, isBackupKind } from '@jellycare/backups/kinds'
import { notFound } from 'next/navigation'
import { Card, CardHeader, EmptyState, formatDateTime, formatRelative } from '@/components/ui'
import { BackupMetrics } from '@/components/site-dashboard'
import { getBackupTargets, type BackupRunView, type BackupTargetView } from '@/lib/backups'
import { getSiteDashboard } from '@/lib/dashboard'
import { getSiteHeader } from '@/lib/queries'
import { assertMembership, canManage, requireUser } from '@/lib/session'
import {
  deleteBackupTargetAction,
  runBackupNowAction,
  setBackupTargetEnabledAction,
} from '../../../backup-actions'
import { BackupTargetForm, EditarAlvo } from './backup-target-form'

export const dynamic = 'force-dynamic'

/**
 * As cópias de segurança de um site.
 *
 * Dois mundos na mesma secção: os WordPress mostram o que a WP Umbrella
 * reporta; os outros mostram as cópias do worker de backups do Jellycare —
 * o que se copia, quando correu a última, e quando foi verificada pela
 * última vez com um restauro de teste. Um site WordPress também pode ter
 * cópias do Jellycare (a base de dados de outra app, por exemplo).
 */
export default async function CopiasPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const user = await requireUser()

  const header = await getSiteHeader(id)
  if (!header) notFound()
  assertMembership(user, header.site.organizationId)
  const gerivel = canManage(user, header.site.organizationId)

  const [dashboard, alvos] = await Promise.all([
    header.verified ? getSiteDashboard(id) : Promise.resolve(null),
    getBackupTargets(id),
  ])

  return (
    <div className="space-y-6">
      {dashboard?.backups && <BackupMetrics snapshot={dashboard.backups} />}

      {alvos.map((alvo) => (
        <AlvoCard
          key={alvo.id}
          alvo={alvo}
          gerivel={gerivel}
          siteId={id}
          cofreConfigurado={Boolean(process.env.JELLYCARE_BACKUP_PUBLIC_KEY)}
        />
      ))}

      {!dashboard?.backups && alvos.length === 0 && !gerivel && (
        <Card>
          <EmptyState>Ainda não há cópias de segurança configuradas para este site.</EmptyState>
        </Card>
      )}

      {gerivel && (
        <Card>
          <CardHeader title={alvos.length === 0 ? 'Configurar cópias de segurança' : 'Acrescentar outra cópia'} />
          <p className="px-5 pt-4 text-sm text-ink-600">
            Uma cópia por noite, guardada fora do alojamento do site, cifrada e com histórico: 7
            diárias, 4 semanais e 12 mensais. Uma vez por mês, a cópia mais recente é restaurada e
            conferida automaticamente.
          </p>
          <BackupTargetForm siteId={id} cofreConfigurado={Boolean(process.env.JELLYCARE_BACKUP_PUBLIC_KEY)} />
        </Card>
      )}
    </div>
  )
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  const unidades = ['B', 'KB', 'MB', 'GB', 'TB']
  let valor = bytes
  let i = 0
  while (valor >= 1024 && i < unidades.length - 1) {
    valor /= 1024
    i++
  }
  return `${valor.toLocaleString('pt-PT', { maximumFractionDigits: valor < 10 && i > 0 ? 1 : 0 })} ${unidades[i]}`
}

function Estado({ run, vazio }: { run: BackupRunView | null; vazio: string }) {
  if (!run) return <span className="text-ink-400">{vazio}</span>
  const cor = run.status === 'ok' ? 'text-saudavel' : run.status === 'failed' ? 'text-alarme' : 'text-ink-600'
  const texto = run.status === 'ok' ? 'OK' : run.status === 'failed' ? 'Falhou' : 'A correr'
  return (
    <span>
      <span className={`font-semibold ${cor}`}>{texto}</span>{' '}
      <span className="text-ink-600" title={formatDateTime(run.startedAt)}>
        {formatRelative(run.startedAt)}
      </span>
    </span>
  )
}

function AlvoCard({
  alvo,
  gerivel,
  siteId,
  cofreConfigurado,
}: {
  alvo: BackupTargetView
  gerivel: boolean
  siteId: string
  cofreConfigurado: boolean
}) {
  const tipo = isBackupKind(alvo.kind) ? BACKUP_KINDS[alvo.kind].label : alvo.kind
  const verificacoes = (alvo.ultimoRestauro?.details.checks ?? []) as { name: string; ok: boolean; detail: string }[]
  return (
    <Card>
      <CardHeader
        title={alvo.label}
        action={
          gerivel ? (
            <div className="flex flex-wrap gap-2">
              <form action={runBackupNowAction}>
                <input type="hidden" name="targetId" value={alvo.id} />
                <Botao>Copiar agora</Botao>
              </form>
              <form action={setBackupTargetEnabledAction}>
                <input type="hidden" name="targetId" value={alvo.id} />
                <input type="hidden" name="enabled" value={alvo.enabled ? 'false' : 'true'} />
                <Botao>{alvo.enabled ? 'Pausar' : 'Retomar'}</Botao>
              </form>
            </div>
          ) : undefined
        }
      />
      <div className="grid gap-4 px-5 py-4 text-sm sm:grid-cols-3">
        <div>
          <p className="text-xs text-ink-400">Última cópia</p>
          <p className="mt-1">
            <Estado run={alvo.ultimaCopia} vazio="Ainda nenhuma" />
          </p>
          {alvo.ultimaCopia?.status === 'failed' && alvo.ultimaCopia.error && (
            <p className="mt-1 text-xs text-alarme">{alvo.ultimaCopia.error}</p>
          )}
        </div>
        <div>
          <p className="text-xs text-ink-400">Último restauro de teste</p>
          <p className="mt-1">
            <Estado run={alvo.ultimoRestauro} vazio="Ainda não foi feito" />
          </p>
          {verificacoes.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-ink-600">
              {verificacoes.map((v) => (
                <li key={v.name} className={v.ok ? '' : 'text-alarme'}>
                  {v.ok ? '✓' : '✗'} {v.detail}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <p className="text-xs text-ink-400">Tamanho e ficheiros</p>
          <p className="mt-1">
            {formatBytes(alvo.ultimaCopiaBoa?.totalBytes ?? null)}
            {alvo.ultimaCopiaBoa?.fileCount
              ? ` · ${alvo.ultimaCopiaBoa.fileCount.toLocaleString('pt-PT')} ${alvo.ultimaCopiaBoa.fileCount === 1 ? 'ficheiro' : 'ficheiros'}`
              : ''}
          </p>
          <p className="mt-1 text-xs text-ink-400">
            {tipo}
            {alvo.enabled
              ? alvo.nextBackupAt
                ? ` · próxima ${formatDateTime(alvo.nextBackupAt)}`
                : ''
              : ' · em pausa'}
          </p>
        </div>
      </div>

      {gerivel && isBackupKind(alvo.kind) && (
        <div className="flex flex-wrap border-t border-ink-100 px-5 py-3">
          <EditarAlvo
            siteId={siteId}
            cofreConfigurado={cofreConfigurado}
            edicao={{
              targetId: alvo.id,
              kind: alvo.kind,
              label: alvo.label,
              hour: alvo.hour,
              config: alvo.config,
              credenciaisGuardadas: alvo.credenciaisGuardadas,
              credenciaisApagadas: alvo.credenciaisApagadas,
              legacy: alvo.legacyCredentials,
            }}
          />
        </div>
      )}

      {alvo.recentes.length > 0 && (
        <details className="border-t border-ink-100 px-5 py-3 text-sm">
          <summary className="cursor-pointer text-xs font-semibold text-ink-600">Histórico</summary>
          <ul className="mt-2 divide-y divide-ink-100">
            {alvo.recentes.map((run) => (
              <li key={run.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                <span className="w-32 shrink-0 text-xs text-ink-600">{formatDateTime(run.startedAt)}</span>
                <span className="text-xs">{run.kind === 'restore_test' ? 'Restauro de teste' : 'Cópia'}</span>
                <Estado run={run} vazio="" />
                {run.kind === 'backup' && run.status === 'ok' && (
                  <span className="text-xs text-ink-400">+{formatBytes(run.bytesAdded)} novos</span>
                )}
                {run.error && <span className="basis-full text-xs text-alarme">{run.error}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {gerivel && (
        <form action={deleteBackupTargetAction} className="border-t border-ink-100 px-5 py-3">
          <input type="hidden" name="targetId" value={alvo.id} />
          <button type="submit" className="text-xs font-medium text-alarme hover:underline">
            Remover esta configuração (as cópias já feitas ficam guardadas)
          </button>
        </form>
      )}
    </Card>
  )
}

function Botao({ children }: { children: React.ReactNode }) {
  return (
    <button
      type="submit"
      className="min-h-9 rounded-lg border border-ink-200 px-3 text-xs font-semibold text-ink-900 hover:bg-ink-50"
    >
      {children}
    </button>
  )
}
