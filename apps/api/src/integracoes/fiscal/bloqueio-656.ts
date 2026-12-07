/**
 * Bloqueio de consumo indevido da SEFAZ (cStat 656).
 * Reenviar nota rejeitada várias vezes faz a SEFAZ bloquear o CNPJ por cerca de 1 hora; cada novo envio
 * durante o bloqueio reinicia a contagem. Aqui, depois de um 656 o sistema NÃO envia mais nada à SEFAZ
 * por 60 minutos (vale para qualquer nota do CNPJ) e mostra quanto falta.
 * O último 656 é lido da trilha de auditoria (sobrevive a reinício e a edição da nota).
 */
import { prisma } from '../../lib/prisma.js';

export const MINUTOS_BLOQUEIO_656 = 60;

export interface BloqueioSefaz {
  bloqueado: boolean;
  /** quando a SEFAZ devolveu o último 656 */
  desde: Date | null;
  /** a partir de quando dá para transmitir de novo */
  liberaEm: Date | null;
  segundosRestantes: number;
  notaId: number | null;
}

export function calcularBloqueio(ultimo656: { data: Date; notaId: number | null } | null, agora = new Date()): BloqueioSefaz {
  if (!ultimo656) return { bloqueado: false, desde: null, liberaEm: null, segundosRestantes: 0, notaId: null };
  const liberaEm = new Date(ultimo656.data.getTime() + MINUTOS_BLOQUEIO_656 * 60_000);
  const segundosRestantes = Math.max(0, Math.ceil((liberaEm.getTime() - agora.getTime()) / 1000));
  return { bloqueado: segundosRestantes > 0, desde: ultimo656.data, liberaEm, segundosRestantes, notaId: ultimo656.notaId };
}

export async function bloqueioSefaz(agora = new Date()): Promise<BloqueioSefaz> {
  const desde = new Date(agora.getTime() - MINUTOS_BLOQUEIO_656 * 60_000);
  const r = await prisma.auditoria.findFirst({
    where: { entidade: 'NotaFiscal', acao: 'ACAO', data: { gte: desde }, detalhes: { contains: '"cStat":"656"' } },
    orderBy: { data: 'desc' },
    select: { data: true, entidadeId: true },
  });
  return calcularBloqueio(r ? { data: r.data, notaId: r.entidadeId } : null, agora);
}

export function mensagemBloqueio(b: BloqueioSefaz): string {
  const min = Math.ceil(b.segundosRestantes / 60);
  const hora = b.liberaEm ? b.liberaEm.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }) : '';
  return `A SEFAZ bloqueou o envio (656 – consumo indevido) por tentativas repetidas. Nada será enviado até ${hora} (faltam ${min} min). Clicar de novo só reinicia o bloqueio. Corrija o que a SEFAZ apontou na primeira rejeição e transmita uma única vez depois disso.`;
}
