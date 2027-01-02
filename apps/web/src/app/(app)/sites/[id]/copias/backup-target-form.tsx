'use client'

import { BACKUP_KINDS, type BackupKind } from '@jellycare/backups/kinds'
import { startTransition, useActionState, useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  createBackupTargetAction,
  updateBackupTargetAction,
  type BackupTargetState,
} from '../../../backup-actions'

/** O que o formulário precisa para editar uma configuração existente. */
export interface BackupTargetEdicao {
  targetId: string
  kind: BackupKind
  label: string
  hour: number
  config: Record<string, string>
  /** Nomes das credenciais guardadas. Os valores o painel não os tem. */
  credenciaisGuardadas: string[]
  /** Apagadas por cima de credenciais antigas: já não estão guardadas. */
  credenciaisApagadas: string[]
  /** Credenciais antigas cujos nomes não se conhecem. */
  legacy: boolean
}

/**
 * Configurar uma cópia de segurança.
 *
 * Os campos vêm da definição de cada tipo (`@jellycare/backups/kinds`), a
 * mesma que o worker usa para validar. Os campos de segredo são `password`
 * e nunca são preenchidos de volta: depois de guardados, o painel já não os
 * consegue ler.
 *
 * Depois de a página carregar, o envio passa por `onSubmit`, que trava o
 * envio nativo. Pelo `action` sozinho, o React 19 limpa todos os campos no
 * fim de cada envio — também quando a validação falha, e quem tinha
 * preenchido sete campos por causa de um que faltava tinha de os escrever
 * todos de novo. Assim só se limpam depois de guardar com sucesso, quando os
 * segredos já não devem ficar no ecrã.
 *
 * O `action` fica lá na mesma, de propósito: antes de o JavaScript carregar
 * (ou se não carregar), é ele que faz o formulário seguir por POST para a
 * ação do servidor. Sem ele, o browser enviava por GET e os segredos — URL
 * da base de dados, chaves do bucket, password SSH — iam parar ao endereço
 * da página, ao histórico e aos logs.
 */
export function BackupTargetForm({
  siteId,
  cofreConfigurado,
  edicao,
  aoTerminar,
}: {
  siteId: string
  cofreConfigurado: boolean
  /** Com isto, o formulário edita em vez de criar. */
  edicao?: BackupTargetEdicao
  /** Chamado depois de uma edição guardada, para fechar o formulário. */
  aoTerminar?: () => void
}) {
  const [kind, setKind] = useState<BackupKind>(edicao?.kind ?? 'postgres_bucket')
  const [state, action, pending] = useActionState<BackupTargetState, FormData>(
    edicao ? updateBackupTargetAction : createBackupTargetAction,
    {},
  )
  const formulario = useRef<HTMLFormElement>(null)
  const definicao = BACKUP_KINDS[kind]

  useEffect(() => {
    if (!state.message) return
    if (edicao) aoTerminar?.()
    else formulario.current?.reset()
  }, [state, edicao, aoTerminar])

  /**
   * O que o campo de uma credencial diz ao editar: «guardado» quando se sabe
   * que está guardada; numa configuração antiga, em que não se sabe, que em
   * branco fica o que lá estiver.
   */
  const marcacao = (nome: string, obrigatoria: boolean): string | undefined => {
    if (!edicao || edicao.credenciaisApagadas.includes(nome)) return undefined
    if (edicao.credenciaisGuardadas.includes(nome) || (edicao.legacy && obrigatoria)) {
      return '•••••• guardado — deixe em branco para manter'
    }
    if (edicao.legacy) return 'Deixe em branco para manter o que estiver guardado'
    return undefined
  }

  const enviar = (evento: FormEvent<HTMLFormElement>) => {
    evento.preventDefault()
    const dados = new FormData(evento.currentTarget)
    startTransition(() => action(dados))
  }

  if (!cofreConfigurado) {
    return (
      <p className="px-5 py-4 text-sm text-ink-600">
        O cofre das credenciais ainda não está configurado neste painel (falta a chave pública do
        worker de backups). Ver <code>docs/backups.md</code>.
      </p>
    )
  }

  return (
    <form ref={formulario} action={action} onSubmit={enviar} className="space-y-4 px-5 py-4">
      <input type="hidden" name="siteId" value={siteId} />
      {edicao && <input type="hidden" name="targetId" value={edicao.targetId} />}

      {edicao ? (
        <p className="text-sm text-ink-600">
          <span className="font-semibold text-ink-900">{definicao.label}.</span> O tipo não muda ao
          editar; para outro tipo, remova esta configuração e crie uma nova. As credenciais em branco
          mantêm-se; escreva só as que quer substituir.
        </p>
      ) : (
      <fieldset>
        <legend className="text-xs text-ink-400">Tipo de site</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {Object.values(BACKUP_KINDS).map((opcao) => (
            <label
              key={opcao.kind}
              className={`cursor-pointer rounded-xl border px-3 py-3 text-sm ${
                kind === opcao.kind ? 'border-ink-900 bg-ink-50' : 'border-ink-200'
              }`}
            >
              <input
                type="radio"
                name="kind"
                value={opcao.kind}
                checked={kind === opcao.kind}
                onChange={() => setKind(opcao.kind)}
                className="sr-only"
              />
              <span className="block font-semibold">{opcao.label}</span>
              <span className="mt-1 block text-xs text-ink-600">{opcao.description}</span>
            </label>
          ))}
        </div>
      </fieldset>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <Campo label="Nome" nome="label" placeholder="Ex.: Base de dados e media" valorInicial={edicao?.label} />
        <label className="block text-xs text-ink-400">
          Hora da cópia diária (Lisboa)
          <select
            name="hour"
            defaultValue={String(edicao?.hour ?? 3)}
            className="mt-1.5 block min-h-11 w-full rounded-lg border border-ink-200 bg-white px-3 text-sm text-ink-900"
          >
            {Array.from({ length: 24 }, (_, hora) => (
              <option key={hora} value={hora}>
                {String(hora).padStart(2, '0')}:00
              </option>
            ))}
          </select>
        </label>
      </div>

      <div key={kind} className="grid gap-3 sm:grid-cols-2">
        {definicao.fields.map((campo) => (
          <div key={campo.name} className={campo.multiline ? 'sm:col-span-2' : ''}>
            <Campo
              label={`${campo.label}${campo.required ? '' : ' (opcional)'}`}
              nome={`f_${campo.name}`}
              placeholder={(campo.secret ? marcacao(campo.name, campo.required) : undefined) ?? campo.placeholder}
              segredo={campo.secret}
              multilinha={campo.multiline}
              valorInicial={campo.secret ? undefined : edicao?.config[campo.name]}
            />
            {campo.help && <p className="mt-1 text-xs text-ink-400">{campo.help}</p>}
          </div>
        ))}
      </div>

      <p className="text-xs text-ink-400">
        As credenciais são cifradas antes de serem guardadas e só o worker de backups as consegue
        ler. Use acessos só de leitura sempre que o serviço os permita.
      </p>

      {state.errors && (
        <ul className="rounded-lg bg-alarme/10 px-3 py-2 text-sm text-alarme">
          {state.errors.map((erro) => (
            <li key={erro}>{erro}</li>
          ))}
        </ul>
      )}
      {state.message && <p className="text-sm text-saudavel">{state.message}</p>}

      <button
        type="submit"
        disabled={pending}
        className="min-h-11 rounded-xl bg-ink-900 px-4 text-sm font-semibold text-white disabled:opacity-60"
      >
        {pending ? 'A guardar…' : edicao ? 'Guardar alterações' : 'Guardar e fazer a primeira cópia'}
      </button>
      {edicao && aoTerminar && (
        <button
          type="button"
          onClick={aoTerminar}
          className="ml-3 min-h-11 rounded-xl border border-ink-200 px-4 text-sm font-semibold text-ink-900"
        >
          Cancelar
        </button>
      )}
    </form>
  )
}

function Campo({
  label,
  nome,
  placeholder,
  segredo = false,
  multilinha = false,
  valorInicial,
}: {
  label: string
  nome: string
  placeholder?: string
  segredo?: boolean
  multilinha?: boolean
  /** Só para campos que não são segredo: o painel não tem os segredos. */
  valorInicial?: string
}) {
  const classes =
    'mt-1.5 block w-full rounded-lg border border-ink-200 bg-white px-3 text-sm text-ink-900 outline-none focus:border-jelly-500'
  return (
    <label className="block text-xs text-ink-400">
      {label}
      {multilinha ? (
        <textarea
          name={nome}
          rows={4}
          placeholder={placeholder}
          defaultValue={valorInicial}
          className={`${classes} py-2 font-mono text-xs`}
        />
      ) : (
        <input
          name={nome}
          type={segredo ? 'password' : 'text'}
          autoComplete={segredo ? 'new-password' : 'off'}
          placeholder={placeholder}
          defaultValue={valorInicial}
          className={`${classes} min-h-11`}
        />
      )}
    </label>
  )
}

/**
 * O botão «Editar» de uma configuração e o formulário que ele abre.
 * Componente cliente à parte para a página continuar a ser do servidor.
 */
export function EditarAlvo({
  siteId,
  cofreConfigurado,
  edicao,
}: {
  siteId: string
  cofreConfigurado: boolean
  edicao: BackupTargetEdicao
}) {
  const [aberto, setAberto] = useState(false)
  const fechar = useCallback(() => setAberto(false), [])
  if (!aberto) {
    return (
      <button
        type="button"
        onClick={() => setAberto(true)}
        className="min-h-9 rounded-lg border border-ink-200 px-3 text-xs font-semibold text-ink-900 hover:bg-ink-50"
      >
        Editar
      </button>
    )
  }
  return (
    <div className="basis-full rounded-xl border border-ink-200 bg-white">
      <BackupTargetForm siteId={siteId} cofreConfigurado={cofreConfigurado} edicao={edicao} aoTerminar={fechar} />
    </div>
  )
}
