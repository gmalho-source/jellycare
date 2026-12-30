import {
  constants,
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto'

/**
 * O cofre das credenciais dos clientes.
 *
 * Cifra híbrida: uma chave AES-256-GCM nova por segredo, embrulhada com a
 * chave **pública** RSA-OAEP do worker de backups. O painel tem só a pública
 * — consegue guardar credenciais, nunca as consegue ler. Só o worker de
 * backups tem a privada. Quem levasse a base de dados, ou o painel inteiro,
 * levava texto cifrado.
 *
 * Formato: `v1.<chave embrulhada>.<iv>.<tag>.<texto cifrado>`, tudo em
 * base64url. O prefixo de versão existe para se poder trocar o algoritmo sem
 * partir os segredos já guardados.
 */

const VERSAO = 'v1'

export interface BackupKeyPair {
  publicKey: string
  privateKey: string
}

/** Gera o par de chaves. Corre-se uma vez; ver `docs/backups.md`. */
export function generateBackupKeyPair(): BackupKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return { publicKey, privateKey }
}

/**
 * As chaves chegam por variável de ambiente, onde uma PEM com quebras de
 * linha é incómoda de guardar. Aceita-se a PEM tal qual, com `\n` escritos,
 * ou em base64.
 */
export function normalizePem(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('-----BEGIN')) return trimmed.replace(/\\n/g, '\n')
  return Buffer.from(trimmed, 'base64').toString('utf8')
}

export function sealSecrets(publicKeyPem: string, secrets: Record<string, string>): string {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const cifrado = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const embrulhada = publicEncrypt(
    { key: normalizePem(publicKeyPem), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    key,
  )
  return [VERSAO, embrulhada, iv, tag, cifrado]
    .map((parte) => (typeof parte === 'string' ? parte : parte.toString('base64url')))
    .join('.')
}

export function openSecrets(privateKeyPem: string, sealed: string): Record<string, string> {
  const [versao, embrulhada, iv, tag, cifrado] = sealed.split('.')
  if (versao !== VERSAO || !embrulhada || !iv || !tag || !cifrado) {
    throw new Error('Segredo selado em formato desconhecido.')
  }
  const key = privateDecrypt(
    { key: normalizePem(privateKeyPem), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(embrulhada, 'base64url'),
  )
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  const claro = Buffer.concat([
    decipher.update(Buffer.from(cifrado, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
  return JSON.parse(claro) as Record<string, string>
}
