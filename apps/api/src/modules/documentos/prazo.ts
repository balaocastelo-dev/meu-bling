/**
 * Conta do prazo de garantia no calendário.
 *
 * Somar meses com `setMonth` estoura o dia que não existe (31/01 + 1 mês vira 02 ou 03/03).
 * Aqui o dia é limitado ao último dia do mês de destino: 31/01 + 1 mês = 28/02, ou 29/02
 * em ano bissexto. A hora do dia original é mantida.
 */
export type UnidadeGarantia = 'MESES' | 'DIAS';

export interface PrazoGarantia {
  valor: number;
  unidade: UnidadeGarantia;
}

export const GARANTIA_PADRAO_MESES = 3;
export const CHAVE_GARANTIA_PADRAO = 'vendas.garantiaPadraoMeses';

const MAX_MESES = 120;
const MAX_DIAS = 3650;

export function prazoSalvo(valor: unknown, unidade: unknown): PrazoGarantia | null {
  if (unidade !== 'MESES' && unidade !== 'DIAS') return null;
  const n = typeof valor === 'number' ? valor : typeof valor === 'string' && valor.trim() !== '' ? Number(valor) : NaN;
  if (!Number.isInteger(n) || n < 1) return null;
  if (unidade === 'MESES' && n > MAX_MESES) return null;
  if (unidade === 'DIAS' && n > MAX_DIAS) return null;
  return { valor: n, unidade };
}

/** Último dia do mês (mês 0 = janeiro). */
export function ultimoDiaDoMes(ano: number, mes: number): number {
  return new Date(ano, mes + 1, 0).getDate();
}

export function somarPrazo(data: Date, valor: number, unidade: UnidadeGarantia): Date {
  const r = new Date(data.getTime());
  const inteiro = Math.trunc(valor);
  if (unidade === 'DIAS') {
    r.setDate(r.getDate() + inteiro);
    return r;
  }
  const dia = r.getDate();
  // dia 1 primeiro: setMonth no dia 31 de janeiro cairia em março
  r.setDate(1);
  r.setMonth(r.getMonth() + inteiro);
  r.setDate(Math.min(dia, ultimoDiaDoMes(r.getFullYear(), r.getMonth())));
  return r;
}

export function textoPrazo(valor: number, unidade: UnidadeGarantia): string {
  if (unidade === 'DIAS') {
    if (valor <= 0) return 'sem garantia';
    return valor === 1 ? '1 dia' : `${valor} dias`;
  }
  if (valor <= 0) return 'sem garantia';
  if (valor === 1) return '1 mês';
  if (valor === 12) return '12 meses (1 ano)';
  return `${valor} meses`;
}

/** dd/mm/aaaa no calendário local (a data da venda é gravada ao meio-dia). */
export function dataBr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function rotuloGarantia(texto: string, validaAte: Date): string {
  const curto = texto.replace(' (1 ano)', '');
  return `${curto}, até ${dataBr(validaAte)}`;
}

/**
 * Nada gravado na venda nem no item: é venda antiga. O documento segue a regra que já valia
 * (item comum = 3 meses; aparelho novo com certificado = 12 meses).
 */
export function semPrazoGravado(
  item: { garantiaValor?: number | null; garantiaUnidade?: string | null; garantiaMeses?: number | null },
  venda?: { garantiaValor?: number | null; garantiaUnidade?: string | null } | null,
): boolean {
  if (prazoSalvo(item.garantiaValor, item.garantiaUnidade)) return false;
  if (typeof item.garantiaMeses === 'number' && Number.isInteger(item.garantiaMeses) && item.garantiaMeses > 0) return false;
  if (venda && prazoSalvo(venda.garantiaValor, venda.garantiaUnidade)) return false;
  return true;
}
