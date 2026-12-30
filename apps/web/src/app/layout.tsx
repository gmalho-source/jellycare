import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import './globals.css'

export const metadata: Metadata = {
  title: 'Jellycare',
  description: 'Manutenção ativa e proativa de websites — um produto Jelly.',
  // No iPhone, o atalho no ecrã principal abre sem a barra do Safari. A barra
  // de estado fica por cima do escuro da barra lateral, e a moldura empurra o
  // conteúdo para baixo dela (ver `safe-top` em globals.css).
  appleWebApp: {
    capable: true,
    title: 'Jellycare',
    statusBarStyle: 'black-translucent',
  },
}

export const viewport: Viewport = {
  themeColor: '#16161a',
  // Sem isto, `env(safe-area-inset-*)` vale sempre zero e a barra do fundo
  // fica por baixo do indicador do iPhone.
  viewportFit: 'cover',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-PT">
      <body className="min-h-screen antialiased">
        {/* Na app instalada no iPhone a barra de estado é transparente. Esta
            faixa escura fica fixa por trás dela, para o relógio não se
            sobrepor ao conteúdo quando a página rola. Num browser normal a
            margem de cima é zero e a faixa não tem altura. */}
        <div
          aria-hidden
          className="pointer-events-none fixed inset-x-0 top-0 z-50 h-[env(safe-area-inset-top)] bg-[#16161a]"
        />
        {children}
      </body>
    </html>
  )
}
