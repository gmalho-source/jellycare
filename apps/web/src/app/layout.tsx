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
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  )
}
