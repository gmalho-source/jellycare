# Cópias de segurança

Cópias diárias dos sites que não são WordPress. Os WordPress continuam na WP
Umbrella e aparecem na mesma secção do painel.

## O que se copia

| Tipo | O que entra na cópia |
|---|---|
| App com Postgres e bucket (ex.: Scallent) | `pg_dump` em SQL da base de dados, e os ficheiros do bucket S3/R2 |
| Alojamento partilhado (SFTP e MySQL) | Os ficheiros da pasta do site por SFTP, e o `mysqldump` corrido por SSH |
| Site estático em Git | Um *bundle* com o repositório inteiro: todos os ramos e etiquetas |

Os construtores (Webflow, Wix, Shopify) ficam de fora: não dão uma exportação
completa.

**Pasta do site (SFTP).** Escreve-se como o servidor a vê: `public_html` é
relativa à pasta do utilizador, `/home/utilizador/site` é absoluta.

**Token Git.** Só leitura do conteúdo. O utilizador que o acompanha escolhe-se
pelo serviço: `x-access-token` no GitHub, `oauth2` no GitLab, `x-token-auth`
no Bitbucket, `git` nos restantes.

## Como funciona

- **Worker próprio** (`apps/backup`, app Fly `jellycare-backup`), separado do
  worker das verificações: as cópias movem gigabytes e não podem atrasar a
  monitorização. Lê os alvos vencidos do Postgres de 5 em 5 minutos, sem fila e
  sem Redis, e faz uma tarefa de cada vez.
- **restic** para guardar: cifra antes de sair da máquina, deduplica (só o que
  mudou sobe) e comprime. Um repositório por alvo, em
  `<bucket>/<site>/<alvo>`.
- **Espelhos no volume** (`/data`): os ficheiros e o repositório Git ficam
  espelhados no disco do worker, e cada noite só descarrega o que mudou. Os
  espelhos de alvos removidos saem no arranque seguinte do worker.
- **Retenção**: 7 diárias, 4 semanais, 12 mensais. Aplicada depois de cada
  cópia bem-sucedida, nunca antes.
- **Restauro de teste mensal** (o primeiro, um dia depois da primeira cópia):
  restaura o snapshot mais recente para uma pasta temporária no volume (não
  no `/tmp` da máquina, que é pequeno) e confere-o —
  dump completo, com a marca de fim; número de ficheiros igual ao da cópia;
  `git bundle verify`; e `restic check` a ler 5% dos dados no bucket.
- **Problemas do site**: duas cópias seguidas falhadas abrem `backup_failed`,
  que a cópia seguinte bem feita fecha. Um restauro de teste falhado abre
  `backup_restore_failed` e repete-se no dia seguinte, até passar; só um
  restauro bem feito o fecha. Um restauro interrompido a meio (um deploy, por
  exemplo) também se repete no dia seguinte. Cada problema pertence ao seu alvo: num site com
  dois alvos, a cópia boa de um não fecha o problema do outro. Remover um alvo
  no painel fecha os problemas dele. Aparecem em «Problemas» e no relatório.

### Credenciais dos clientes

Os segredos (URL da base de dados, chaves do bucket, password SFTP, token Git)
são selados no painel com a chave **pública** do worker de backups (RSA-OAEP
3072 + AES-256-GCM, `packages/backups/src/vault.ts`). O painel guarda-os mas
nunca os consegue ler; só o worker de backups tem a chave privada. Quem levasse
a base de dados ou o painel levava texto cifrado.

Nos servidores dos clientes, nenhum segredo vai na linha de comandos: a
password do Postgres vai em `PGPASSWORD`, a do MySQL em `MYSQL_PWD` pelo stdin
do ssh, o token do Git num cabeçalho por variável de ambiente.

A chave SSH de cada servidor é registada na primeira cópia e exigida daí em
diante: se mudar, a cópia falha em vez de entregar a password a quem estiver
no meio. Se o alojador mudar mesmo de servidor, apaga-se o `known_hosts` desse
alvo no volume (`/data/backups/<alvo>/known_hosts`).

## Configurar (uma vez)

### 1. Backblaze B2

1. Criar um bucket **privado** na região **EU Central**.
2. Em *Lifecycle Settings*, regra para o bucket inteiro: *Keep prior versions
   for this number of days* = **30**.
   O restic apaga dados antigos ao aplicar a retenção; com esta regra, o que é
   «apagado» fica escondido mas recuperável durante 30 dias. Um `forget`
   errado, ou malicioso, não destrói nada de imediato.
   O Object Lock não serve aqui: bloqueia o apagar de que o restic precisa
   para aplicar a retenção.
3. Criar uma *Application Key* só para este bucket, sem a capacidade
   `deleteFiles` (só `listBuckets`, `listFiles`, `readFiles`, `writeFiles`).
   Sem ela, a chave do Jellycare não consegue apagar versões de vez.
   **Confirmar no primeiro deploy** que a retenção do restic funciona com esta
   chave (a primeira cópia bem-sucedida corre-a). Se o B2 recusar, dar
   `deleteFiles` e contar só com a regra dos 30 dias.
4. Tomar nota do endpoint S3 do bucket (ex.:
   `https://s3.eu-central-003.backblazeb2.com`).

### 2. Chaves

```bash
pnpm --filter @jellycare/backups build
node -e "import('./packages/backups/dist/index.js').then(({generateBackupKeyPair}) => { const k = generateBackupKeyPair(); console.log('PUBLICA=' + Buffer.from(k.publicKey).toString('base64')); console.log('PRIVADA=' + Buffer.from(k.privateKey).toString('base64')) })"
openssl rand -base64 48   # chave-mestra dos repositórios
```

**Guardar a chave privada e a chave-mestra num gestor de passwords**, fora do
Fly. A password de cada repositório deriva da chave-mestra; **perder a
chave-mestra é perder o acesso a todas as cópias**. Perder a privada obriga a
reintroduzir as credenciais de todos os alvos no painel.

### 3. Fly

```bash
fly apps create jellycare-backup
fly volumes create backup_data --size 20 --region fra -a jellycare-backup
fly secrets set -a jellycare-backup \
  DATABASE_URL=... \
  JELLYCARE_BACKUP_PRIVATE_KEY=<PRIVADA> \
  JELLYCARE_BACKUP_REPO_KEY=<chave-mestra> \
  JELLYCARE_BACKUP_S3_ENDPOINT=https://s3.eu-central-003.backblazeb2.com \
  JELLYCARE_BACKUP_S3_BUCKET=<bucket> \
  JELLYCARE_BACKUP_S3_ACCESS_KEY_ID=<keyID> \
  JELLYCARE_BACKUP_S3_SECRET_ACCESS_KEY=<applicationKey>
fly secrets set -a jellycare-web JELLYCARE_BACKUP_PUBLIC_KEY=<PUBLICA>
fly deploy -c fly/backup.toml
fly machine update <id> --vm-cpus 1 --vm-memory 1024 -a jellycare-backup
```

As tabelas (`backup_targets`, `backup_runs`) são criadas pelas migrações do
`jellycare-worker`, que o deploy normal já corre.

O volume de 20 GB tem de caber os espelhos de todos os sites. Aumenta-se com
`fly volumes extend`.

## Custos

Armazenamento B2 a 6,95 USD/TB/mês, com a retenção a ocupar 1,3 a 2× o tamanho
dos sites; máquina `shared-cpu-1x` de 1 GB e volume de 20 GB no Fly. Para
dezenas de sites, menos de 15 €/mês.

## Restaurar à mão

O painel não restaura sites (de propósito: um restauro é uma decisão, não um
botão). Para restaurar:

```bash
export AWS_ACCESS_KEY_ID=<keyID> AWS_SECRET_ACCESS_KEY=<applicationKey>
export RESTIC_REPOSITORY=s3:https://s3.eu-central-003.backblazeb2.com/<bucket>/<siteId>/<alvoId>
export RESTIC_PASSWORD=$(node -e "console.log(require('crypto').createHmac('sha256', process.argv[1]).update('jellycare-backup:' + process.argv[2]).digest('base64url'))" "<chave-mestra>" "<alvoId>")
restic snapshots
restic restore latest --target ./restauro
```

O snapshot traz `database/database.sql` (carregar com `psql` ou `mysql`),
`files/` e `repository/repository.bundle` (`git clone repository.bundle`).

Remover um alvo no painel **não apaga as cópias** no bucket. Para as apagar de
vez, apaga-se a pasta `<siteId>/<alvoId>` no B2.

## Editar uma configuração

O botão «Editar» de cada cópia muda o nome, a hora, os campos visíveis e as
credenciais. O tipo não muda: para outro tipo, remove-se e cria-se outra.

O painel não consegue ler as credenciais guardadas (só o worker tem a chave
privada). Para uma edição poder trocar só uma delas, são seladas **campo a
campo** (formato v2: um JSON com o nome de cada campo à vista e o valor
selado). Na edição, um campo de credencial em branco mantém o que lá estava;
o painel sela as novas por cima sem abrir as outras (`mergeSealedFields`).
As configurações guardadas antes disto (formato v1, um só bloco) continuam a
funcionar: ficam por baixo, e as alterações por cima. Guardar uma edição
agenda uma cópia para já, para confirmar que a configuração nova funciona.

## Versão do pg_dump

A imagem traz o `pg_dump` 18 (`apps/backup/Dockerfile`). Exporta de qualquer
Postgres até ao 18, mas recusa um servidor mais recente («server version
mismatch»). Quando um cliente passar a um Postgres mais novo, sobe-se o pacote
`postgresql-client-N` no Dockerfile e faz-se deploy.

## Limitações desta versão

- Os problemas das cópias aparecem no painel, em «Problemas» e no relatório,
  mas ainda não enviam email no momento: o envio de alertas vive no worker das
  verificações.
- O portal dos clientes ainda não mostra a secção.
- O deploy do `jellycare-backup` é manual (`fly deploy -c fly/backup.toml`);
  não está no workflow de deploy até a app existir e ter os secrets.
