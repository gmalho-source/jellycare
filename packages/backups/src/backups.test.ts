import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cleanError,
  generateBackupKeyPair,
  gitAuthEnv,
  libpqEnv,
  effectiveSecrets,
  validateKind,
  mergeSealedFields,
  sealSecretFields,
  sealedFieldNames,
  splitAndValidateEdit,
  mysqldumpScript,
  nextDailyRun,
  obscure,
  openSecrets,
  repositoryFor,
  repositoryPassword,
  Restic,
  repositoryMissing,
  runBackup,
  runRestoreTest,
  tokenUserFor,
  sealSecrets,
  splitAndValidate,
} from './index.js'

function tem(comando: string): boolean {
  try {
    execFileSync(comando, ['version'], { stdio: 'ignore' })
    return true
  } catch {
    try {
      execFileSync(comando, ['--version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
}

const CHAVES = generateBackupKeyPair()

describe('cofre', () => {
  it('sela com a pública e só abre com a privada', () => {
    const selado = sealSecrets(CHAVES.publicKey, { databaseUrl: 'postgres://u:p@h/db' })
    expect(selado.startsWith('v1.')).toBe(true)
    expect(selado).not.toContain('postgres://')
    expect(openSecrets(CHAVES.privateKey, selado)).toEqual({ databaseUrl: 'postgres://u:p@h/db' })
  })

  it('outra chave privada não abre', () => {
    const outra = generateBackupKeyPair()
    const selado = sealSecrets(CHAVES.publicKey, { token: 'x' })
    expect(() => openSecrets(outra.privateKey, selado)).toThrow()
  })

  it('um segredo adulterado não abre', () => {
    const partes = sealSecrets(CHAVES.publicKey, { token: 'segredo' }).split('.')
    const cifrado = Buffer.from(partes[4]!, 'base64url')
    cifrado[0] = cifrado[0]! ^ 1
    partes[4] = cifrado.toString('base64url')
    expect(() => openSecrets(CHAVES.privateKey, partes.join('.'))).toThrow()
  })

  it('aceita a chave em base64, como vem de uma variável de ambiente', () => {
    const b64 = Buffer.from(CHAVES.publicKey).toString('base64')
    const selado = sealSecrets(b64, { a: '1' })
    expect(openSecrets(Buffer.from(CHAVES.privateKey).toString('base64'), selado)).toEqual({ a: '1' })
  })
})

describe('cofre campo a campo (v2)', () => {
  it('sela cada campo à parte e abre tudo junto', () => {
    const selado = sealSecretFields(CHAVES.publicKey, { databaseUrl: 'postgres://u:p@h/db', token: 't' })
    expect(selado).not.toContain('postgres://')
    expect(sealedFieldNames(selado)).toEqual({ names: ['databaseUrl', 'token'], removed: [], legacy: false })
    expect(openSecrets(CHAVES.privateKey, selado)).toEqual({ databaseUrl: 'postgres://u:p@h/db', token: 't' })
  })

  it('uma edição substitui só o campo que mudou, sem abrir os outros', () => {
    const antes = sealSecretFields(CHAVES.publicKey, { databaseUrl: 'postgres://a', bucketAccessKeyId: 'k1' })
    const depois = mergeSealedFields(CHAVES.publicKey, antes, { bucketAccessKeyId: 'k2', bucketSecretAccessKey: 's2' })
    expect(openSecrets(CHAVES.privateKey, depois)).toEqual({
      databaseUrl: 'postgres://a',
      bucketAccessKeyId: 'k2',
      bucketSecretAccessKey: 's2',
    })
  })

  it('apaga campos do v2 sem abrir os outros', () => {
    const antes = sealSecretFields(CHAVES.publicKey, { databaseUrl: 'postgres://a', bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' })
    const depois = mergeSealedFields(CHAVES.publicKey, antes, {}, ['bucketAccessKeyId', 'bucketSecretAccessKey'])
    expect(openSecrets(CHAVES.privateKey, depois)).toEqual({ databaseUrl: 'postgres://a' })
  })

  it('apagar por cima de um v1 não faz voltar a chave antiga', () => {
    const antigo = sealSecrets(CHAVES.publicKey, { databaseUrl: 'postgres://a', bucketAccessKeyId: 'k1', bucketSecretAccessKey: 's1' })
    const trocada = mergeSealedFields(CHAVES.publicKey, antigo, { bucketAccessKeyId: 'k2' })
    const semBucket = mergeSealedFields(CHAVES.publicKey, trocada, {}, ['bucketAccessKeyId', 'bucketSecretAccessKey'])
    expect(openSecrets(CHAVES.privateKey, semBucket)).toEqual({ databaseUrl: 'postgres://a' })
    const nomes = sealedFieldNames(semBucket)
    expect(nomes).toEqual({ names: [], removed: ['bucketAccessKeyId', 'bucketSecretAccessKey'], legacy: true })
    // Voltar a pôr o bucket sem as chaves não passa: já não estão guardadas.
    expect(
      splitAndValidateEdit('postgres_bucket', { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'm' }, nomes).ok,
    ).toBe(false)
    // Com chaves novas, passa, e são essas que ficam.
    const deVolta = mergeSealedFields(CHAVES.publicKey, semBucket, { bucketAccessKeyId: 'k3', bucketSecretAccessKey: 's3' })
    expect(openSecrets(CHAVES.privateKey, deVolta)).toEqual({ databaseUrl: 'postgres://a', bucketAccessKeyId: 'k3', bucketSecretAccessKey: 's3' })
  })

  it('o worker ignora chaves do bucket sem endpoint nem nome', () => {
    const s = { databaseUrl: 'postgres://a', bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' }
    const efetivas = effectiveSecrets('postgres_bucket', {}, s)
    expect(efetivas).toEqual({ databaseUrl: 'postgres://a' })
    expect(validateKind('postgres_bucket', {}, efetivas)).toEqual([])
    expect(effectiveSecrets('postgres_bucket', { bucketName: 'm' }, s)).toEqual(s)
  })

  it('um segredo antigo (v1) fica por baixo e as alterações por cima', () => {
    const antigo = sealSecrets(CHAVES.publicKey, { databaseUrl: 'postgres://antigo', token: 'velho' })
    const editado = mergeSealedFields(CHAVES.publicKey, antigo, { token: 'novo' })
    expect(sealedFieldNames(editado)).toEqual({ names: ['token'], removed: [], legacy: true })
    expect(openSecrets(CHAVES.privateKey, editado)).toEqual({ databaseUrl: 'postgres://antigo', token: 'novo' })
    // E o v1 continua a abrir sozinho.
    expect(openSecrets(CHAVES.privateKey, antigo)).toEqual({ databaseUrl: 'postgres://antigo', token: 'velho' })
  })
})

describe('validação de uma edição', () => {
  it('os segredos vazios mantêm-se, e só os novos são devolvidos', () => {
    const r = splitAndValidateEdit(
      'postgres_bucket',
      { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'media', bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' },
      { names: ['databaseUrl'], legacy: false },
    )
    expect(r).toEqual({
      ok: true,
      value: {
        config: { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'media' },
        secrets: { bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' },
      },
    })
  })

  it('acrescentar o bucket sem as chaves não passa', () => {
    const r = splitAndValidateEdit(
      'postgres_bucket',
      { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'media' },
      { names: ['databaseUrl'], legacy: false },
    )
    expect(r.ok).toBe(false)
  })

  it('com as chaves já guardadas, mudar só o nome do bucket passa', () => {
    const r = splitAndValidateEdit(
      'postgres_bucket',
      { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'outro' },
      { names: ['databaseUrl', 'bucketAccessKeyId', 'bucketSecretAccessKey'], legacy: false },
    )
    expect(r.ok).toBe(true)
  })

  it('num segredo antigo, os campos contam como guardados', () => {
    expect(splitAndValidateEdit('postgres_bucket', {}, { names: [], legacy: true }).ok).toBe(true)
    // Mudar só o nome do bucket numa configuração antiga: as chaves podem
    // estar guardadas, e o worker confere-o com os valores reais.
    expect(
      splitAndValidateEdit(
        'postgres_bucket',
        { bucketEndpoint: 'https://x.r2.cloudflarestorage.com', bucketName: 'outro' },
        { names: [], legacy: true },
      ).ok,
    ).toBe(true)
  })

  it('chaves do bucket sem endpoint nem nome não passam, ao criar nem ao editar', () => {
    const chaves = { databaseUrl: 'postgres://u:p@h/db', bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' }
    expect(splitAndValidate('postgres_bucket', chaves).ok).toBe(false)
    expect(
      splitAndValidateEdit('postgres_bucket', { bucketAccessKeyId: 'k', bucketSecretAccessKey: 's' }, { names: ['databaseUrl'], legacy: false }).ok,
    ).toBe(false)
  })

  it('tirar o endpoint e o nome numa edição tira o bucket, mesmo com chaves guardadas', () => {
    const guardadas = { names: ['databaseUrl', 'bucketAccessKeyId', 'bucketSecretAccessKey'], legacy: false }
    expect(splitAndValidateEdit('postgres_bucket', {}, guardadas).ok).toBe(true)
    expect(splitAndValidateEdit('postgres_bucket', {}, { names: [], legacy: true }).ok).toBe(true)
  })

  it('sem o segredo obrigatório e sem nada guardado, falha', () => {
    expect(splitAndValidateEdit('postgres_bucket', {}, { names: [], legacy: false }).ok).toBe(false)
  })
})

describe('validação dos tipos', () => {
  it('separa a configuração visível dos segredos', () => {
    const r = splitAndValidate('git', { repoUrl: 'https://github.com/o/r.git', token: 't0k' })
    expect(r).toEqual({ ok: true, value: { config: { repoUrl: 'https://github.com/o/r.git' }, secrets: { token: 't0k' } } })
  })

  it('exige o bucket completo ou nada', () => {
    const r = splitAndValidate('postgres_bucket', { databaseUrl: 'postgres://u:p@h/db', bucketName: 'media' })
    expect(r.ok).toBe(false)
  })

  it('SFTP sem password nem chave não passa', () => {
    const r = splitAndValidate('sftp_mysql', { host: 'servidor.pt', username: 'u', remotePath: 'public_html' })
    expect(r.ok).toBe(false)
  })

  it('MySQL sem credenciais não passa', () => {
    const r = splitAndValidate('sftp_mysql', {
      host: 'servidor.pt', username: 'u', remotePath: 'public_html', password: 'p', mysqlDatabase: 'site',
    })
    expect(r.ok).toBe(false)
  })

  it('recusa repositórios fora de HTTPS', () => {
    expect(splitAndValidate('git', { repoUrl: 'git@github.com:o/r.git' }).ok).toBe(false)
  })
})

describe('segredos fora da linha de comandos', () => {
  it('o URL do Postgres vira variáveis do libpq', () => {
    expect(libpqEnv('postgresql://leitor:p%40ss@db.exemplo.pt:6543/app?sslmode=require')).toEqual({
      PGHOST: 'db.exemplo.pt',
      PGPORT: '6543',
      PGDATABASE: 'app',
      PGUSER: 'leitor',
      PGPASSWORD: 'p@ss',
      PGCONNECT_TIMEOUT: '30',
      PGSSLMODE: 'require',
    })
  })

  it('o script do mysqldump aguenta aspas nas credenciais', () => {
    const script = mysqldumpScript("base", "u'1", "p'w$`")
    expect(script).toContain(`MYSQL_PWD='p'\\''w$\`'`)
    expect(script).toContain(`--user='u'\\''1'`)
  })

  it('o utilizador do token depende do serviço', () => {
    expect(tokenUserFor('https://github.com/o/r.git')).toBe('x-access-token')
    expect(tokenUserFor('https://gitlab.com/o/r.git')).toBe('oauth2')
    expect(tokenUserFor('https://gitlab.empresa.pt/o/r.git')).toBe('oauth2')
    expect(tokenUserFor('https://bitbucket.org/o/r.git')).toBe('x-token-auth')
    expect(tokenUserFor('https://git.empresa.pt/o/r.git')).toBe('git')
    expect(gitAuthEnv('t', 'https://gitlab.com/o/r.git').GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from('oauth2:t').toString('base64')}`,
    )
  })

  it('o token do Git vai no cabeçalho, por variável de ambiente', () => {
    const env = gitAuthEnv('abc')
    expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from('x-access-token:abc').toString('base64')}`)
  })

  it('as mensagens de erro não levam credenciais', () => {
    expect(cleanError('falhou postgres://leitor:segredo@db/app password=xyz')).toBe('falhou postgres://***@db/app password=***')
  })

  it.skipIf(!tem('rclone'))('a ofuscação é a do rclone', () => {
    const revelado = execFileSync('rclone', ['reveal', obscure('pássw0rd $x')]).toString().trim()
    expect(revelado).toBe('pássw0rd $x')
  })
})

describe('agenda', () => {
  it('a cópia diária cai à hora certa em Lisboa, no inverno e no verão', () => {
    // Inverno: Lisboa = UTC.
    expect(nextDailyRun(3, new Date('2026-12-30T10:00:00Z')).toISOString()).toBe('2026-12-31T03:00:00.000Z')
    // Verão: Lisboa = UTC+1, as 3h são as 2h UTC.
    expect(nextDailyRun(3, new Date('2026-07-01T10:00:00Z')).toISOString()).toBe('2026-07-02T02:00:00.000Z')
  })

  it('a senha de cada repositório é estável e diferente por alvo', () => {
    expect(repositoryPassword('mestra', 'a')).toBe(repositoryPassword('mestra', 'a'))
    expect(repositoryPassword('mestra', 'a')).not.toBe(repositoryPassword('mestra', 'b'))
  })
})

const comFerramentas = tem('restic') && tem('rclone') && tem('pg_dump') && Boolean(process.env.TEST_DATABASE_URL)

describe.skipIf(!comFerramentas)('cópia e restauro a sério (restic local)', () => {
  const base = mkdtempSync(join(tmpdir(), 'jellycare-backups-test-'))
  const repos = join(base, 'repos')
  const masterKey = 'chave-mestra-de-teste'

  function job(targetId: string, extra: Partial<Parameters<typeof runBackup>[0]>) {
    return {
      targetId,
      siteId: 'site-teste',
      config: {},
      secrets: {},
      location: repositoryFor({ localPath: repos }, 'site-teste', targetId),
      repositoryPassword: repositoryPassword(masterKey, targetId),
      workDir: join(base, 'work', targetId),
      ...extra,
    } as Parameters<typeof runBackup>[0]
  }

  it('Postgres e ficheiros: copia, só guarda o que mudou, e o restauro confere', async () => {
    const origem = join(base, 'bucket')
    mkdirSync(join(origem, 'uploads'), { recursive: true })
    for (let i = 0; i < 20; i++) writeFileSync(join(origem, 'uploads', `foto-${i}.jpg`), `imagem ${i} `.repeat(500))

    const alvo = job('pg', {
      kind: 'postgres_bucket',
      secrets: { databaseUrl: process.env.TEST_DATABASE_URL! },
      filesSourceOverride: origem,
    })

    const primeira = await runBackup(alvo)
    expect(primeira.snapshotId).toMatch(/^[0-9a-f]{64}$/)
    expect(primeira.parts.map((p) => p.name).sort()).toEqual(['database', 'files'])
    expect(primeira.parts.find((p) => p.name === 'files')?.files).toBe(20)

    writeFileSync(join(origem, 'uploads', 'nova.jpg'), 'nova')
    const segunda = await runBackup(alvo)
    // A segunda cópia só sobe o que mudou.
    expect(segunda.bytesAdded).toBeLessThan(primeira.bytesAdded)

    const teste = await runRestoreTest(alvo, { fileCount: 21 })
    expect(teste.checks.every((c) => c.ok)).toBe(true)
    expect(teste.checks.map((c) => c.name).sort()).toEqual(['database', 'files', 'integrity'])
  }, 120_000)

  it('um bucket vazio copia-se e o restauro de teste passa', async () => {
    const vazio = join(base, 'bucket-vazio')
    mkdirSync(vazio)
    const alvo = job('pg-vazio', {
      kind: 'postgres_bucket',
      secrets: { databaseUrl: process.env.TEST_DATABASE_URL! },
      filesSourceOverride: vazio,
    })
    const copia = await runBackup(alvo)
    expect(copia.parts.find((p) => p.name === 'files')?.files).toBe(0)
    const teste = await runRestoreTest(alvo, { fileCount: 0 })
    expect(teste.checks.every((c) => c.ok)).toBe(true)
  }, 120_000)

  it('uma password errada num repositório que existe aparece como tal, sem init', async () => {
    const certo = job('pg', { kind: 'postgres_bucket' })
    const errado = new Restic(certo.location, 'password-errada')
    const erro = await errado.ensure().then(() => null, (e: unknown) => e)
    expect(erro).toBeTruthy()
    expect(repositoryMissing(erro)).toBe(false)
    expect(String((erro as Error).message)).toMatch(/wrong password|no key found/i)
  }, 60_000)

  it('um dump que falha não chega ao repositório', async () => {
    const alvo = job('pg-falha', {
      kind: 'postgres_bucket',
      secrets: { databaseUrl: 'postgres://ninguem:errada@127.0.0.1:1/nada' },
    })
    await expect(runBackup(alvo)).rejects.toThrow(/pg_dump falhou/)
    await expect(runRestoreTest(alvo)).rejects.toThrow()
  }, 60_000)

  it('Git: espelho, bundle e git bundle verify no restauro', async () => {
    const repo = join(base, 'repo')
    mkdirSync(repo)
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
    git('init', '-q', '-b', 'main')
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'primeiro')
    git('tag', 'v1')

    const alvo = job('git', { kind: 'git', config: { repoUrl: 'https://exemplo.pt/r.git' }, filesSourceOverride: repo })
    const copia = await runBackup(alvo)
    expect(copia.parts[0]?.name).toBe('repository')

    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'segundo')
    await runBackup(alvo)

    // Em produção o worker não corre dentro de um repositório Git, e o
    // `git bundle verify` recusa-se fora de um. Os testes correm dentro do
    // repositório do Jellycare, o que escondia isso: aqui sai-se dele.
    const antes = process.cwd()
    process.chdir(mkdtempSync(join(tmpdir(), 'fora-de-repositorio-')))
    try {
      const teste = await runRestoreTest({ ...alvo, scratchDir: join(base, 'restauros') })
      expect(teste.checks.find((c) => c.name === 'repository')?.ok).toBe(true)
      expect(teste.checks.every((c) => c.ok)).toBe(true)
    } finally {
      process.chdir(antes)
    }
  }, 120_000)
})
