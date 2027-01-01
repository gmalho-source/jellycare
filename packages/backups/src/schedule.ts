/**
 * Quando corre a próxima cópia e o próximo restauro de teste.
 *
 * As cópias são diárias, à hora escolhida em Lisboa — de madrugada por
 * omissão, quando os sites têm menos tráfego. Os restauros de teste são
 * mensais. Feito à mão com `Intl` e não com uma biblioteca de datas: só é
 * preciso saber que horas são em Lisboa num dado instante.
 */

export const BACKUP_TIME_ZONE = 'Europe/Lisbon'

function horaEmLisboa(instante: Date): { dia: string; hora: number; minuto: number } {
  const partes = new Intl.DateTimeFormat('en-GB', {
    timeZone: BACKUP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instante)
  const valor = (tipo: string) => partes.find((p) => p.type === tipo)?.value ?? '0'
  return {
    dia: `${valor('year')}-${valor('month')}-${valor('day')}`,
    hora: Number(valor('hour')),
    minuto: Number(valor('minute')),
  }
}

/** O próximo instante, depois de `now`, em que são `hour`:00 em Lisboa. */
export function nextDailyRun(hour: number, now: Date): Date {
  // Anda de hora a hora até encontrar a hora certa em Lisboa. No máximo 25
  // passos (o dia da mudança de hora tem 25 horas), e resolve a mudança de
  // hora sem tabela nenhuma.
  const inicio = new Date(now)
  inicio.setUTCMinutes(0, 0, 0)
  for (let i = 1; i <= 26; i++) {
    const candidato = new Date(inicio.getTime() + i * 3_600_000)
    if (horaEmLisboa(candidato).hora === hour) return candidato
  }
  return new Date(now.getTime() + 24 * 3_600_000)
}

/** O primeiro restauro de teste vem um dia depois da primeira cópia; os outros, 30 dias depois. */
export function nextRestoreTest(now: Date, first = false): Date {
  return new Date(now.getTime() + (first ? 1 : 30) * 24 * 3_600_000)
}
