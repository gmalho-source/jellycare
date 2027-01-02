# Worker de backups: restic, rclone, pg_dump, ssh e git.
#
# Uma imagem à parte da do worker das verificações: não precisa do Chromium,
# precisa destas ferramentas, e é a única que guarda a chave privada do cofre
# das credenciais dos clientes.
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS build
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter "./packages/*" --filter @jellycare/backup exec tsc -p tsconfig.json
RUN pnpm deploy --legacy --filter=@jellycare/backup --prod /prod/backup

FROM base AS runtime
# O pg_dump tem de ser da mesma versão principal do servidor ou mais recente:
# um pg_dump 17 recusa um Postgres 18 («server version mismatch»), e foi assim
# que a primeira cópia da Scallent falhou — o Neon já a tem no 18. O da Debian
# é o 15, por isso vem do repositório oficial do PostgreSQL, na versão mais
# recente (18), que exporta de todas as anteriores. Quando um cliente passar
# a um Postgres mais novo, sobe-se aqui.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-18 restic rclone openssh-client sshpass git \
  && apt-get purge -y curl gnupg && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /prod/backup ./

# Sem root: o processo só precisa do volume. O dono do /data é acertado no
# arranque, porque um volume do Fly nasce do root.
#
# O utilizador chama-se `jellycare` e não `backup`: a Debian já traz um
# utilizador de sistema `backup` (UID 34), e o `useradd` recusava-se.
RUN useradd --create-home --uid 1001 jellycare && chown -R jellycare:jellycare /app
ENV RESTIC_CACHE_DIR=/data/restic-cache
CMD ["sh", "-c", "mkdir -p /data/backups /data/restic-cache && chown -R jellycare:jellycare /data && exec su jellycare -s /bin/sh -c 'node dist/index.js'"]
