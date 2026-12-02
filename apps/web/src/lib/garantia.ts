/**
 * Mesma conta do servidor (apps/api/src/modules/documentos/prazo.ts):
 * 31/01 + 1 mês = 28/02, ou 29/02 em ano bissexto. A tela só mostra a prévia;
 * o PDF e o certificado usam o cálculo do servidor.
 */
export type UnidadePrazo = 'MESES' | 'DIAS';

export interface Prazo {
  valor: number;
  unidade: UnidadePrazo;
}

function ultimoDia(ano: number, mes: number) {
  return new Date(ano, mes + 1, 0).getDate();
}

export function somarPrazo(data: Date, valor: number, unidade: UnidadePrazo): Date {
  const r = new Date(data.getTime());
  const inteiro = Math.trunc(valor);
  if (unidade === 'DIAS') {
    r.setDate(r.getDate() + inteiro);
    return r;
  }
  const dia = r.getDate();
  r.setDate(1);
  r.setMonth(r.getMonth() + inteiro);
  r.setDate(Math.min(dia, ultimoDia(r.getFullYear(), r.getMonth())));
  return r;
}

/** yyyy-mm-dd (ou ISO) da venda + prazo → data local ao meio-dia. */
export function fimGarantia(iso: string, prazo: Prazo): Date | null {
  const dia = (iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || !prazo.valor) return null;
  const [a, m, d] = dia.split('-').map(Number);
  return somarPrazo(new Date(a, m - 1, d, 12, 0, 0, 0), prazo.valor, prazo.unidade);
}

export function textoPrazo(prazo: Prazo): string {
  if (prazo.unidade === 'DIAS') return prazo.valor === 1 ? '1 dia' : `${prazo.valor} dias`;
  if (prazo.valor === 1) return '1 mês';
  return `${prazo.valor} meses`;
}
