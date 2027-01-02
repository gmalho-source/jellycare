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

/**
 * Formato v2: cada credencial selada à parte, num JSON com os nomes à vista.
 *
 * O painel não tem a chave privada e não consegue abrir nada. Com tudo num só
 * bloco (v1), editar uma configuração obrigava a reescrever todas as
 * credenciais. Seladas campo a campo, o painel substitui só a que mudou —
 * por exemplo, acrescentar as chaves do bucket — e sabe que campos já
 * existem, sem nunca ler nenhum valor.
 *
 * Um bloco v1 antigo fica em `_base` e as alterações por cima: as
 * configurações guardadas antes deste formato continuam a funcionar.
 */
interface SealedV2 {
  v: 2
  fields: Record<string, string>
}

const BASE = '_base'
/**
 * Marca de «apagado». Apagar um campo que também pode estar no bloco v1 de
 * baixo não chega para o tirar: o do bloco antigo voltava a aparecer. A marca
 * esconde-o, e um valor novo escrito depois substitui a marca.
 */
const APAGADO = '-'

function parseV2(sealed: string): SealedV2 | null {
  if (!sealed.startsWith('{')) return null
  const dados = JSON.parse(sealed) as SealedV2
  if (dados.v !== 2 || typeof dados.fields !== 'object') throw new Error('Segredo selado em formato desconhecido.')
  return dados
}

/** Sela cada credencial à parte (formato v2). */
export function sealSecretFields(publicKeyPem: string, secrets: Record<string, string>): string {
  return mergeSealedFields(publicKeyPem, null, secrets)
}

/**
 * Acrescenta ou substitui credenciais num segredo já selado, sem o abrir.
 * Os campos que não vêm em `changes` ficam como estavam.
 */
export function mergeSealedFields(
  publicKeyPem: string,
  existing: string | null,
  changes: Record<string, string>,
  /** Campos a apagar. Sobre um bloco v1 antigo ficam marcados como apagados. */
  remove: readonly string[] = [],
): string {
  const fields: Record<string, string> = {}
  if (existing) {
    const v2 = parseV2(existing)
    if (v2) Object.assign(fields, v2.fields)
    else fields[BASE] = existing
  }
  const temBase = BASE in fields
  for (const nome of remove) {
    if (nome === BASE) continue
    if (temBase) fields[nome] = APAGADO
    else delete fields[nome]
  }
  for (const [nome, valor] of Object.entries(changes)) {
    if (nome === BASE) continue
    fields[nome] = sealSecrets(publicKeyPem, { [nome]: valor })
  }
  return JSON.stringify({ v: 2, fields } satisfies SealedV2)
}

/**
 * Que credenciais um segredo selado tem, sem as abrir. `legacy` diz que há um
 * bloco v1 antigo cujos nomes não se conhecem — quem valida deve assumir que
 * as obrigatórias lá estão, porque passaram na validação quando foi guardado.
 */
export function sealedFieldNames(sealed: string): { names: string[]; removed: string[]; legacy: boolean } {
  const v2 = parseV2(sealed)
  if (!v2) return { names: [], removed: [], legacy: true }
  const entradas = Object.entries(v2.fields).filter(([nome]) => nome !== BASE)
  return {
    names: entradas.filter(([, valor]) => valor !== APAGADO).map(([nome]) => nome),
    removed: entradas.filter(([, valor]) => valor === APAGADO).map(([nome]) => nome),
    legacy: BASE in v2.fields,
  }
}

export function openSecrets(privateKeyPem: string, sealed: string): Record<string, string> {
  const v2 = parseV2(sealed)
  if (v2) {
    const resultado: Record<string, string> = {}
    const base = v2.fields[BASE]
    if (base) Object.assign(resultado, openSecretsV1(privateKeyPem, base))
    for (const [nome, selado] of Object.entries(v2.fields)) {
      if (nome === BASE) continue
      if (selado === APAGADO) {
        delete resultado[nome]
        continue
      }
      const valor = openSecretsV1(privateKeyPem, selado)[nome]
      if (valor !== undefined) resultado[nome] = valor
    }
    return resultado
  }
  return openSecretsV1(privateKeyPem, sealed)
}

function openSecretsV1(privateKeyPem: string, sealed: string): Record<string, string> {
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
