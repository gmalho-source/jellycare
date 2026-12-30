import { redirect } from 'next/navigation'
import { Brand } from '@/components/brand'
import { FONTES_PORTAL_CORPO, FontPreload } from '@/components/font-preload'
import { getCurrentUser } from '@/lib/session'
import '@/styles/fonts-portal.css'
import { LoginForm } from './form'

export const dynamic = 'force-dynamic'

/**
 * Entrada.
 *
 * Fundo escuro, como as barras de topo, e pela mesma razão: a marca é branca
 * e vermelha e não sobrevive a fundo claro. Aqui o motivo é também outro —
 * é o primeiro ecrã que um cliente vê do produto, e vale a pena que a marca
 * ocupe o lugar em vez de se encolher num canto.
 *
 * O cartão do formulário fica branco de propósito: é onde se escreve, e um
 * campo de texto sobre escuro obrigaria a rever contrastes por um ganho
 * estético duvidoso.
 */
export default async function LoginPage() {
  if (await getCurrentUser()) redirect('/')

  // A porta de entrada do portal: com a marca Jelly. O tema fica por fora,
  // para o fundo ink desta página não dar lugar ao papel do tema.
  return (
    <>
      <FontPreload hrefs={FONTES_PORTAL_CORPO} />
      <div className="tema-jelly">
        {/* As margens de segurança por dentro do fundo escuro: na app
            instalada o login não fica por baixo da barra de estado nem do
            entalhe, e o escuro continua a ir até às bordas. */}
        <div className="flex min-h-screen items-center justify-center bg-ink-900 px-6 py-12 pb-[max(3rem,env(safe-area-inset-bottom))] pl-[max(1.5rem,env(safe-area-inset-left))] pr-[max(1.5rem,env(safe-area-inset-right))] pt-[max(3rem,env(safe-area-inset-top))]">
          <div className="w-full max-w-sm">
            <div className="mb-8 flex flex-col items-center text-center">
              <Brand className="h-9" />
              <p className="mt-3.5 text-sm text-shell-muted">
                Manutenção ativa e proativa de websites
              </p>
            </div>

            <LoginForm />

            <p className="mt-6 text-center text-xs text-shell-muted">
              Um produto{' '}
              <a
                href="https://jelly.pt"
                target="_blank"
                rel="noopener"
                className="underline underline-offset-2 hover:text-white"
              >
                Jelly
              </a>
              . O acesso é por convite.
            </p>
          </div>
        </div>
      </div>
    </>
  )
}
