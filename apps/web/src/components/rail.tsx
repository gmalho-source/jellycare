'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useRef, type ReactNode } from 'react'
import { Icone } from './icons'

/**
 * A coluna de navegação, dentro da barra lateral escura.
 *
 * Uma coluna no ecrã largo, uma faixa que rola na horizontal no telemóvel. A
 * faixa rola dentro de si própria — a página não — porque nove secções não
 * cabem em 390px e empilhá-las empurrava o conteúdo para fora do primeiro
 * ecrã.
 *
 * No telemóvel, três cuidados para o polegar acertar:
 *
 * - margem de 16px nas pontas e espaço entre ligações. Encostado à borda, um
 *   toque na primeira ligação cai no gesto de recuar do iPhone;
 * - alvos de 48px de altura e o fundo afastado do indicador do iPhone
 *   (ver a moldura);
 * - a secção ativa é trazida para o meio da faixa a cada mudança de página.
 *   Sem isso, a quinta secção abria e o realce ficava fora do ecrã, à
 *   direita — e as vizinhas, que são o próximo toque, encostadas à borda.
 */
export function RailList({ children }: { children: ReactNode }) {
  const lista = useRef<HTMLUListElement>(null)
  const pathname = usePathname()

  useEffect(() => {
    const ul = lista.current
    // No ecrã largo a lista é uma coluna e não rola na horizontal.
    if (!ul || ul.scrollWidth <= ul.clientWidth) return
    const ativo = ul.querySelector<HTMLElement>('[aria-current="page"]')
    if (!ativo) return
    const item = ativo.closest('li') ?? ativo
    ul.scrollLeft = item.offsetLeft - (ul.clientWidth - item.offsetWidth) / 2
  }, [pathname])

  return (
    <nav>
      <ul
        ref={lista}
        className="flex snap-x snap-proximity scroll-px-4 gap-1.5 overflow-x-auto px-4 pb-1 pt-2.5 [scrollbar-width:none] lg:snap-none lg:flex-col lg:gap-0.5 lg:overflow-visible lg:px-2 lg:py-0"
      >
        {children}
      </ul>
    </nav>
  )
}

/** O rótulo que separa dois grupos de ligações. Só no ecrã largo. */
export function RailGrupo({ children }: { children: ReactNode }) {
  return (
    <li className="hidden px-4 pb-1.5 pt-4 lg:block">
      <span className="font-mono text-[0.625rem] uppercase tracking-[0.14em] text-shell-muted">
        {children}
      </span>
    </li>
  )
}

export function RailLink({
  href,
  icone,
  exato = false,
  marca,
  extra,
  children,
}: {
  href: string
  icone?: string
  /** A visão geral é prefixo de todas as outras secções: só conta exata. */
  exato?: boolean
  /** Ponto de gravidade à esquerda do rótulo, para a lista de sites. */
  marca?: ReactNode
  /** Contagem ou valor à direita. */
  extra?: ReactNode
  children: ReactNode
}) {
  const pathname = usePathname()
  const ativo = exato ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)

  return (
    <li className="snap-start lg:snap-align-none">
      <Link
        href={href}
        aria-current={ativo ? 'page' : undefined}
        className={`relative flex min-h-12 items-center gap-2.5 whitespace-nowrap rounded-xl px-3.5 text-sm font-medium lg:min-h-11 lg:px-3 ${
          ativo
            ? 'bg-shell-raised text-white'
            : 'text-shell-text hover:bg-shell-raised hover:text-white'
        }`}
      >
        {/* O marcador vermelho é o único vermelho da marca fora do wordmark.
            No telemóvel a faixa é horizontal e um traço à esquerda não se
            lê, por isso só aparece a partir de `lg`. */}
        {ativo && (
          <span
            aria-hidden
            className="absolute left-0 top-1/2 hidden h-5 w-[3px] -translate-y-1/2 rounded-r-sm bg-jelly-500 lg:block"
          />
        )}
        {marca}
        {icone !== undefined && <Icone nome={icone} className="h-4 w-4 shrink-0" />}
        <span className="truncate">{children}</span>
        {extra !== undefined && (
          <>
            <span className="flex-1" />
            {extra}
          </>
        )}
      </Link>
    </li>
  )
}

/** A contagem à direita de uma ligação da coluna. */
export function RailContagem({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-full bg-shell-line px-2 py-0.5 text-[0.6875rem] font-semibold text-white">
      {children}
    </span>
  )
}
