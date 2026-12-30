import type { MetadataRoute } from 'next'

/**
 * O manifesto da app web: o que permite guardar o Jellycare no ecrã do
 * telemóvel e abri-lo sem a barra do browser.
 *
 * `start_url` é a raiz para toda a gente. Quem é só cliente é reencaminhado
 * para o portal pelo layout do painel, por isso o mesmo atalho serve os dois.
 * O fundo e o tema são o escuro da barra lateral: é a primeira cor que se vê
 * ao abrir, e evita o clarão branco entre o toque e a primeira página.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Jellycare',
    short_name: 'Jellycare',
    description: 'Manutenção ativa e proativa de websites — um produto Jelly.',
    lang: 'pt-PT',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#16161a',
    theme_color: '#16161a',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}
