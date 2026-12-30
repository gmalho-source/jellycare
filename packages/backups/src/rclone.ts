import { createCipheriv, randomBytes } from 'node:crypto'

/**
 * O rclone lê a configuração de um remoto de variáveis de ambiente
 * (`RCLONE_CONFIG_<NOME>_<OPÇÃO>`), o que evita escrever ficheiros de
 * configuração com credenciais no disco.
 *
 * A password de um remoto SFTP tem de ir «ofuscada» no formato do próprio
 * rclone. Não é cifra — a chave é pública, está no código do rclone — mas é o
 * formato que ele aceita. Feito aqui em vez de chamar `rclone obscure`, para
 * a password não passar pela linha de comandos.
 */
const CHAVE_DO_RCLONE = Buffer.from([
  0x9c, 0x93, 0x5b, 0x48, 0x73, 0x0a, 0x55, 0x4d, 0x6b, 0xfd, 0x7c, 0x63, 0xc8, 0x86, 0xa9, 0x2b,
  0xd3, 0x90, 0x19, 0x8e, 0xb8, 0x12, 0x8a, 0xfb, 0xf4, 0xde, 0x16, 0x2b, 0x8b, 0x95, 0xf6, 0x38,
])

export function obscure(plain: string): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-ctr', CHAVE_DO_RCLONE, iv)
  const cifrado = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cifrado]).toString('base64url')
}

export function s3RemoteEnv(name: string, options: {
  endpoint: string
  accessKeyId: string
  secretAccessKey: string
  region?: string
}): Record<string, string> {
  const p = `RCLONE_CONFIG_${name.toUpperCase()}_`
  return {
    [`${p}TYPE`]: 's3',
    [`${p}PROVIDER`]: 'Other',
    [`${p}ENDPOINT`]: options.endpoint,
    [`${p}ACCESS_KEY_ID`]: options.accessKeyId,
    [`${p}SECRET_ACCESS_KEY`]: options.secretAccessKey,
    [`${p}REGION`]: options.region || 'auto',
    // Só leitura do lado do cliente: nunca criar o bucket por engano.
    [`${p}NO_CHECK_BUCKET`]: 'true',
  }
}

export function sftpRemoteEnv(name: string, options: {
  host: string
  port: string
  user: string
  password?: string
  privateKey?: string
  knownHostsFile: string
}): Record<string, string> {
  const p = `RCLONE_CONFIG_${name.toUpperCase()}_`
  return {
    [`${p}TYPE`]: 'sftp',
    [`${p}HOST`]: options.host,
    [`${p}PORT`]: options.port,
    [`${p}USER`]: options.user,
    [`${p}KNOWN_HOSTS_FILE`]: options.knownHostsFile,
    ...(options.password ? { [`${p}PASS`]: obscure(options.password) } : {}),
    ...(options.privateKey ? { [`${p}KEY_PEM`]: options.privateKey } : {}),
  }
}
