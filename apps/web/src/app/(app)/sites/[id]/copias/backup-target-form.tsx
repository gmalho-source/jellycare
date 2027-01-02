'use client'

import { BACKUP_KINDS, type BackupKind } from '@jellycare/backups/kinds'
import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent } from 'react'
import { createBackupTargetAction, type BackupTargetState } from '../../../backup-actions'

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
export function BackupTargetForm({ siteId, cofreConfigurado }: { siteId: string; cofreConfigurado: boolean }) {
  const [kind, setKind] = useState<BackupKind>('postgres_bucket')
  const [state, action, pending] = useActionState<BackupTargetState, FormData>(createBackupTargetAction, {})
  const formulario = useRef<HTMLFormElement>(null)
  const definicao = BACKUP_KINDS[kind]

  useEffect(() => {
    if (state.message) formulario.current?.reset()
  }, [state])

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

      <div className="grid gap-3 sm:grid-cols-2">
        <Campo label="Nome" nome="label" placeholder="Ex.: Base de dados e media" />
        <label className="block text-xs text-ink-400">
          Hora da cópia diária (Lisboa)
          <select
            name="hour"
            defaultValue="3"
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
              placeholder={campo.placeholder}
              segredo={campo.secret}
              multilinha={campo.multiline}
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
        {pending ? 'A guardar…' : 'Guardar e fazer a primeira cópia'}
      </button>
    </form>
  )
}

function Campo({
  label,
  nome,
  placeholder,
  segredo = false,
  multilinha = false,
}: {
  label: string
  nome: string
  placeholder?: string
  segredo?: boolean
  multilinha?: boolean
}) {
  const classes =
    'mt-1.5 block w-full rounded-lg border border-ink-200 bg-white px-3 text-sm text-ink-900 outline-none focus:border-jelly-500'
  return (
    <label className="block text-xs text-ink-400">
      {label}
      {multilinha ? (
        <textarea name={nome} rows={4} placeholder={placeholder} className={`${classes} py-2 font-mono text-xs`} />
      ) : (
        <input
          name={nome}
          type={segredo ? 'password' : 'text'}
          autoComplete={segredo ? 'new-password' : 'off'}
          placeholder={placeholder}
          className={`${classes} min-h-11`}
        />
      )}
    </label>
  )
}
