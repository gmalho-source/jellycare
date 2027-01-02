/**
 * Os tipos de site que o Jellycare sabe copiar.
 *
 * Cada tipo diz que campos pede, quais são segredo e como se validam. O painel
 * desenha o formulário a partir daqui, e o worker valida outra vez antes de
 * correr: um formulário pode ser contornado, o worker não.
 *
 * Os segredos nunca chegam ao painel em claro depois de guardados (ver
 * `vault.ts`); para os alterar, escreve-se tudo de novo.
 */

export type BackupKind = 'postgres_bucket' | 'sftp_mysql' | 'git'

export interface BackupField {
  name: string
  label: string
  secret: boolean
  required: boolean
  placeholder?: string
  help?: string
  /** Campos de várias linhas, como uma chave privada SSH. */
  multiline?: boolean
}

export interface BackupKindDefinition {
  kind: BackupKind
  label: string
  description: string
  fields: BackupField[]
}

export const BACKUP_KINDS: Record<BackupKind, BackupKindDefinition> = {
  postgres_bucket: {
    kind: 'postgres_bucket',
    label: 'App com Postgres e ficheiros num bucket',
    description:
      'Sites como a Scallent (Next.js, Payload): cópia diária da base de dados Postgres e dos ficheiros guardados num bucket S3 ou R2.',
    fields: [
      {
        name: 'databaseUrl',
        label: 'URL da base de dados',
        secret: true,
        required: true,
        placeholder: 'postgres://utilizador:password@anfitriao:5432/base',
        help: 'De preferência um utilizador só de leitura.',
      },
      { name: 'bucketEndpoint', label: 'Endpoint S3 do bucket', secret: false, required: false, placeholder: 'https://<conta>.r2.cloudflarestorage.com' },
      { name: 'bucketName', label: 'Nome do bucket', secret: false, required: false },
      { name: 'bucketPrefix', label: 'Pasta dentro do bucket', secret: false, required: false, help: 'Vazio copia o bucket inteiro.' },
      { name: 'bucketRegion', label: 'Região do bucket', secret: false, required: false, placeholder: 'auto' },
      { name: 'bucketAccessKeyId', label: 'Access key do bucket', secret: true, required: false, help: 'Uma chave só de leitura.' },
      { name: 'bucketSecretAccessKey', label: 'Secret key do bucket', secret: true, required: false },
    ],
  },
  sftp_mysql: {
    kind: 'sftp_mysql',
    label: 'Alojamento partilhado (SFTP e MySQL)',
    description:
      'Sites PHP ou HTML em cPanel e semelhantes: ficheiros por SFTP e, se houver, a base de dados MySQL exportada por SSH.',
    fields: [
      { name: 'host', label: 'Servidor', secret: false, required: true, placeholder: 'servidor.alojamento.pt' },
      { name: 'port', label: 'Porta SSH', secret: false, required: false, placeholder: '22' },
      { name: 'username', label: 'Utilizador', secret: false, required: true },
      { name: 'remotePath', label: 'Pasta do site', secret: false, required: true, placeholder: 'public_html' },
      { name: 'password', label: 'Password SSH/SFTP', secret: true, required: false, help: 'Ou a chave privada abaixo.' },
      { name: 'privateKey', label: 'Chave privada SSH', secret: true, required: false, multiline: true },
      { name: 'mysqlDatabase', label: 'Base de dados MySQL', secret: false, required: false, help: 'Vazio se o site não tiver base de dados.' },
      { name: 'mysqlUser', label: 'Utilizador MySQL', secret: true, required: false },
      { name: 'mysqlPassword', label: 'Password MySQL', secret: true, required: false },
    ],
  },
  git: {
    kind: 'git',
    label: 'Site estático num repositório Git',
    description:
      'Sites na Vercel ou na Netlify sem base de dados: um espelho completo do repositório, com todos os ramos e etiquetas.',
    fields: [
      { name: 'repoUrl', label: 'Endereço HTTPS do repositório', secret: false, required: true, placeholder: 'https://github.com/organizacao/site.git' },
      { name: 'token', label: 'Token de leitura', secret: true, required: false, help: 'Para repositórios privados: um token só com leitura do conteúdo.' },
    ],
  },
}

export function isBackupKind(value: string): value is BackupKind {
  return Object.hasOwn(BACKUP_KINDS, value)
}

export interface SplitInput {
  config: Record<string, string>
  secrets: Record<string, string>
}

/**
 * Separa o que veio do formulário em configuração visível e segredos, e
 * valida. Devolve a lista de erros em português, pronta a mostrar.
 */
export function splitAndValidate(
  kind: BackupKind,
  input: Record<string, string | undefined>,
): { ok: true; value: SplitInput } | { ok: false; errors: string[] } {
  const definicao = BACKUP_KINDS[kind]
  const config: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  const errors: string[] = []

  for (const campo of definicao.fields) {
    const valor = (input[campo.name] ?? '').trim()
    if (campo.required && !valor) errors.push(`Falta «${campo.label}».`)
    if (!valor) continue
    if (campo.secret) secrets[campo.name] = campo.multiline ? `${valor}\n` : valor
    else config[campo.name] = valor
  }

  errors.push(...validateKind(kind, config, secrets))
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { config, secrets } }
}

/**
 * Validação de uma edição. Os campos de segredo vazios ficam como estavam:
 * conta-se que existem se o segredo selado os tem (`existing.names`), ou se
 * é um segredo antigo cujos nomes não se conhecem (`existing.legacy`).
 *
 * Devolve só os segredos **novos**, para o painel os selar por cima dos
 * existentes com `mergeSealedFields`.
 */
export function splitAndValidateEdit(
  kind: BackupKind,
  input: Record<string, string | undefined>,
  existing: { names: string[]; removed?: string[]; legacy: boolean },
): { ok: true; value: SplitInput } | { ok: false; errors: string[] } {
  const definicao = BACKUP_KINDS[kind]
  const config: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  const paraValidar: Record<string, string> = {}
  const errors: string[] = []
  const existentes = new Set(existing.names)
  const apagados = new Set(existing.removed ?? [])
  // As chaves do bucket já guardadas só contam quando o bucket fica
  // configurado (endpoint ou nome). Assim, tirar o endpoint e o nome numa
  // edição tira o bucket, sem as chaves antigas dispararem a regra dos
  // quatro campos; e chaves novas sem endpoint nem nome continuam a dar erro.
  const bucketConfigurado = Boolean((input.bucketEndpoint ?? '').trim() || (input.bucketName ?? '').trim())
  const chaveDoBucket = (nome: string) => nome === 'bucketAccessKeyId' || nome === 'bucketSecretAccessKey'

  for (const campo of definicao.fields) {
    const valor = (input[campo.name] ?? '').trim()
    if (campo.secret) {
      if (valor) {
        secrets[campo.name] = campo.multiline ? `${valor}\n` : valor
        paraValidar[campo.name] = valor
      } else if (
        (existentes.has(campo.name) || (existing.legacy && !apagados.has(campo.name))) &&
        (!chaveDoBucket(campo.name) || bucketConfigurado)
      ) {
        // Num segredo antigo não se sabe que campos há: conta-se que estão lá.
        // Se faltar algum, o worker valida com os valores reais e a cópia
        // seguinte falha a dizer exatamente o quê.
        // Mantém-se. Um valor de marcação só para as regras entre campos;
        // o da base de dados tem a forma de um URL, porque a regra o confere.
        paraValidar[campo.name] = campo.name === 'databaseUrl' ? 'postgres://mantido' : 'mantido'
      } else if (campo.required) {
        errors.push(`Falta «${campo.label}».`)
      }
    } else {
      if (campo.required && !valor) errors.push(`Falta «${campo.label}».`)
      if (valor) config[campo.name] = valor
    }
  }

  errors.push(...validateKind(kind, config, paraValidar))
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { config, secrets } }
}

/**
 * As credenciais que o worker usa de facto. Chaves do bucket sem endpoint nem
 * nome são restos de uma edição que tirou o bucket — numa configuração
 * antiga, o painel não as consegue separar do bloco selado — e ignoram-se.
 * Ao criar, o painel recusa chaves sem endpoint; isto não abre essa porta.
 */
export function effectiveSecrets(
  kind: BackupKind,
  config: Record<string, string>,
  secrets: Record<string, string>,
): Record<string, string> {
  if (kind !== 'postgres_bucket' || config.bucketEndpoint || config.bucketName) return secrets
  const { bucketAccessKeyId: _a, bucketSecretAccessKey: _s, ...resto } = secrets
  return resto
}

/** Nomes das chaves do bucket, para a edição as apagar quando o bucket sai. */
export const BUCKET_SECRET_FIELDS = ['bucketAccessKeyId', 'bucketSecretAccessKey'] as const

/** As regras que dependem de mais do que um campo. */
export function validateKind(
  kind: BackupKind,
  config: Record<string, string>,
  secrets: Record<string, string>,
): string[] {
  const errors: string[] = []
  if (kind === 'postgres_bucket') {
    if (secrets.databaseUrl && !/^postgres(ql)?:\/\//.test(secrets.databaseUrl)) {
      errors.push('O URL da base de dados tem de começar por postgres://.')
    }
    const partes = [config.bucketEndpoint, config.bucketName, secrets.bucketAccessKeyId, secrets.bucketSecretAccessKey]
    if (partes.some(Boolean) && !partes.every(Boolean)) {
      errors.push('Para copiar o bucket são precisos o endpoint, o nome e as duas chaves.')
    }
    if (config.bucketEndpoint && !config.bucketEndpoint.startsWith('https://')) {
      errors.push('O endpoint do bucket tem de começar por https://.')
    }
  }
  if (kind === 'sftp_mysql') {
    if (!secrets.password && !secrets.privateKey) {
      errors.push('É precisa a password SSH ou a chave privada.')
    }
    if (config.port && !/^\d{1,5}$/.test(config.port)) errors.push('A porta tem de ser um número.')
    if (config.mysqlDatabase && (!secrets.mysqlUser || !secrets.mysqlPassword)) {
      errors.push('Para exportar a base de dados MySQL são precisos o utilizador e a password.')
    }
    if (config.host && !/^[a-z0-9.-]+$/i.test(config.host)) errors.push('Servidor inválido.')
  }
  if (kind === 'git') {
    if (config.repoUrl && !/^https:\/\/[^\s]+$/.test(config.repoUrl)) {
      errors.push('O endereço do repositório tem de ser HTTPS.')
    }
  }
  return errors
}
