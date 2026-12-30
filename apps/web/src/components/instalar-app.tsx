'use client'

import { useCallback, useEffect, useState } from 'react'
import { Icone } from './icons'

/**
 * Guardar o Jellycare no ecrã do telemóvel.
 *
 * Duas portas para o mesmo painel: um convite que aparece uma vez, no primeiro
 * acesso neste telemóvel, e um botão na barra de cima para quem disse «agora
 * não» e mudou de ideias. Nenhuma das duas aparece no computador nem quando o
 * Jellycare já está aberto como app.
 *
 * Os dois sistemas instalam de maneira diferente, e o painel diz a verdade
 * sobre cada um:
 *
 * - Android (Chrome, Edge, Samsung Internet) dá um evento, `beforeinstallprompt`,
 *   que se guarda e se dispara no botão: um toque e fica instalado.
 * - O iPhone não deixa nenhum site instalar-se sozinho. O que se pode fazer é
 *   mostrar o caminho: Partilhar → Adicionar ao ecrã principal.
 * - Um browser que não dá nem uma coisa nem outra recebe o caminho genérico,
 *   pelo menu do browser.
 *
 * «Visto» fica guardado neste aparelho (localStorage). É o que torna o convite
 * de uma vez só sem uma coluna nova na base de dados, e é por aparelho de
 * propósito: quem instalou no telemóvel pessoal pode querer o convite no do
 * trabalho.
 */

interface PedidoDeInstalacao extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

type Sistema = 'android' | 'ios' | 'ios-outro-browser' | 'outro'

const CHAVE_VISTO = 'jellycare:convite-app-visto'

function jaInstalada(): boolean {
  if (typeof window === 'undefined') return false
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

function eTelemovel(): boolean {
  return window.matchMedia('(max-width: 1023px) and (pointer: coarse)').matches
}

function sistemaDoAparelho(): Sistema {
  const ua = navigator.userAgent
  // O iPad recente diz-se Mac; distingue-se pelo ecrã tátil.
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
    // Chrome, Firefox e Edge no iPhone também adicionam ao ecrã principal
    // (desde o iOS 16.4), mas o botão de Partilhar está noutro sítio.
    return /CriOS|FxiOS|EdgiOS/.test(ua) ? 'ios-outro-browser' : 'ios'
  }
  if (/Android/.test(ua)) return 'android'
  return 'outro'
}

function lerVisto(): boolean {
  try {
    return window.localStorage.getItem(CHAVE_VISTO) === '1'
  } catch {
    // Navegação privada ou armazenamento bloqueado: sem memória, o convite
    // não insiste — é melhor nunca o mostrar do que mostrá-lo a cada página.
    return true
  }
}

function marcarVisto(): void {
  try {
    window.localStorage.setItem(CHAVE_VISTO, '1')
  } catch {
    // Sem armazenamento não há nada a guardar.
  }
}

export function InstalarApp() {
  const [disponivel, setDisponivel] = useState(false)
  const [aberto, setAberto] = useState(false)
  const [sistema, setSistema] = useState<Sistema>('outro')
  const [pedido, setPedido] = useState<PedidoDeInstalacao | null>(null)

  useEffect(() => {
    if (jaInstalada() || !eTelemovel()) return
    setSistema(sistemaDoAparelho())
    setDisponivel(true)

    const guardarPedido = (evento: Event) => {
      // Sem isto o Chrome mostra a sua própria barra, ao lado do nosso convite.
      evento.preventDefault()
      setPedido(evento as PedidoDeInstalacao)
    }
    const instalada = () => {
      setDisponivel(false)
      setAberto(false)
      marcarVisto()
    }
    window.addEventListener('beforeinstallprompt', guardarPedido)
    window.addEventListener('appinstalled', instalada)

    // Um momento depois de a página assentar, e não em cima do primeiro
    // desenho: quem acabou de entrar quer ver o painel antes de um pedido.
    const temporizador = lerVisto() ? undefined : window.setTimeout(() => setAberto(true), 1500)

    return () => {
      window.removeEventListener('beforeinstallprompt', guardarPedido)
      window.removeEventListener('appinstalled', instalada)
      if (temporizador !== undefined) window.clearTimeout(temporizador)
    }
  }, [])

  const fechar = useCallback(() => {
    marcarVisto()
    setAberto(false)
  }, [])

  const instalar = useCallback(async () => {
    if (!pedido) return
    await pedido.prompt()
    const { outcome } = await pedido.userChoice
    // O mesmo pedido não pode ser usado duas vezes.
    setPedido(null)
    if (outcome === 'accepted') fechar()
  }, [pedido, fechar])

  useEffect(() => {
    if (!aberto) return
    const comTecla = (evento: KeyboardEvent) => {
      if (evento.key === 'Escape') fechar()
    }
    window.addEventListener('keydown', comTecla)
    return () => window.removeEventListener('keydown', comTecla)
  }, [aberto, fechar])

  if (!disponivel) return null

  // O iPhone nunca dá o pedido de instalação; os outros, quando o dão,
  // instalam num toque.
  const iPhone = sistema === 'ios' || sistema === 'ios-outro-browser'
  const instalavel = pedido !== null && !iPhone

  return (
    <>
      <button
        type="button"
        onClick={() => setAberto(true)}
        aria-label="Instalar a app no telemóvel"
        className="flex h-11 w-11 items-center justify-center rounded-xl text-shell-text hover:bg-shell-raised hover:text-white lg:hidden"
      >
        <Icone nome="telemovel" className="h-4 w-4" />
      </button>

      {aberto && (
        <div className="fixed inset-0 z-50 flex items-end bg-black/50 lg:hidden" onClick={fechar}>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="instalar-app-titulo"
            onClick={(evento) => evento.stopPropagation()}
            className="w-full rounded-t-3xl bg-white pl-[max(env(safe-area-inset-left),1.5rem)] pr-[max(env(safe-area-inset-right),1.5rem)] pb-[max(env(safe-area-inset-bottom),1.5rem)] pt-6 text-ink-900 shadow-2xl"
          >
            <div className="flex items-start gap-4">
              <img src="/icons/icon-192.png" alt="" className="h-14 w-14 shrink-0 rounded-2xl" />
              <div className="min-w-0">
                <h2 id="instalar-app-titulo" className="text-lg font-semibold">
                  Use o Jellycare como app
                </h2>
                <p className="mt-1 text-sm text-ink-600">
                  Guarde-o no ecrã principal: abre num toque, em ecrã inteiro, sem a barra do browser.
                </p>
              </div>
            </div>

            {sistema === 'ios' || sistema === 'ios-outro-browser' ? (
              <ol className="mt-5 space-y-3 text-sm">
                <li className="flex items-center gap-3">
                  <Passo n={1} />
                  <span>
                    Toque em <strong>Partilhar</strong>{' '}
                    <IconePartilhar className="inline h-4 w-4 align-[-2px]" />{' '}
                    {sistema === 'ios'
                      ? 'na barra do Safari.'
                      : 'na barra de endereço (no Firefox, no menu ☰). Se não aparecer, abra o Jellycare no Safari.'}
                  </span>
                </li>
                <li className="flex items-center gap-3">
                  <Passo n={2} />
                  <span>
                    Escolha <strong>Adicionar ao ecrã principal</strong>.
                  </span>
                </li>
              </ol>
            ) : pedido ? null : (
              <p className="mt-5 text-sm">
                Abra o menu do browser <strong>⋮</strong> e escolha <strong>Instalar app</strong> ou{' '}
                <strong>Adicionar ao ecrã principal</strong>.
              </p>
            )}

            <div className="mt-6 flex gap-3">
              <button
                type="button"
                onClick={fechar}
                className="min-h-12 flex-1 rounded-xl border border-ink-200 px-4 text-sm font-semibold"
              >
                {instalavel ? 'Agora não' : 'Percebi'}
              </button>
              {instalavel && (
                <button
                  type="button"
                  onClick={() => void instalar()}
                  className="min-h-12 flex-1 rounded-xl bg-ink-900 px-4 text-sm font-semibold text-white"
                >
                  Instalar
                </button>
              )}
            </div>

            <p className="mt-4 text-center text-xs text-ink-400">
              Pode voltar a isto no ícone do telemóvel, na barra de cima.
            </p>
          </div>
        </div>
      )}
    </>
  )
}

function Passo({ n }: { n: number }) {
  return (
    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink-100 text-xs font-semibold">
      {n}
    </span>
  )
}

/** O ícone de Partilhar do Safari, para a pessoa o reconhecer na barra. */
function IconePartilhar({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label="Partilhar"
      role="img"
      className={className}
    >
      <path d="M8 1.5v8.5M5 4.5l3-3 3 3" />
      <path d="M5.5 7H4a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-1.5" />
    </svg>
  )
}
