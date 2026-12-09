/**
 * Descobre, pelo nome/categoria do produto, se o item da venda ganha CERTIFICADO DE GARANTIA
 * (PC, PC Gamer, Notebook, iPhone, Games), se é seminovo e qual o prazo de garantia.
 */
import { normalizar } from '../robo-nf/ncm.js';
import { GARANTIA_NOVO_MESES, GARANTIA_SEMINOVO_MESES } from './config.js';
import { dataBr, prazoSalvo, rotuloGarantia, semPrazoGravado, somarPrazo, textoPrazo, type PrazoGarantia as PrazoSalvo, type UnidadeGarantia } from './prazo.js';

export { dataBr, rotuloGarantia, semPrazoGravado, somarPrazo };

export type TipoCertificado = 'PC' | 'PC_GAMER' | 'NOTEBOOK' | 'IPHONE' | 'GAMES';

/** peças e acessórios: nunca ganham certificado, mesmo citando "notebook", "PC" ou "iPhone" no nome */
const ACESSORIO = /^(gabinete|fonte|placa|memoria|ssd|hd|cooler|water|cabo|capa|capinha|case|pelicula|carregador|bateria|tela|display|frontal|teclado|mouse|suporte|mochila|bolsa|maleta|controle|joystick|headset|fone|adaptador|hub|dock|base|kit|pasta|processador|monitor|webcam|caixa|jogo|game pass|cartao|gift|skin|pen ?drive)\b/;

export function tipoCertificado(nome: string, categoria?: string | null): TipoCertificado | null {
  const n = normalizar(nome);
  const cat = normalizar(categoria);
  if (!n || ACESSORIO.test(n)) return null;
  const t = `${n} ${cat}`;
  if (/\biphone\b/.test(n)) return 'IPHONE';
  if (/\b(notebook|laptop|macbook|chromebook|ultrabook)\b/.test(n)) return 'NOTEBOOK';
  if (/\b(playstation|ps[45]|xbox|nintendo switch|switch (oled|lite|2)|console|steam deck|rog ally|legion go)\b/.test(n)) return 'GAMES';
  const ehPc = /\b(pc|computador|desktop|cpu completa|mini pc|all in one|imac|mac mini|mac studio|workstation)\b/.test(n);
  if (ehPc && /\bgamer\b|\b(rtx|gtx|rx) ?\d{3,4}\b|\bgeforce\b|\bradeon\b/.test(t)) return 'PC_GAMER';
  if (ehPc) return 'PC';
  // categoria explícita e nome sem cara de acessório
  if (/\bpc gamer\b/.test(cat)) return 'PC_GAMER';
  if (/\b(computadores|desktops?)\b/.test(cat)) return 'PC';
  if (/\bnotebooks?\b/.test(cat)) return 'NOTEBOOK';
  if (/\b(consoles?|videogames?)\b/.test(cat)) return 'GAMES';
  return null;
}

export function ehSeminovo(nome: string, categoria?: string | null): boolean {
  return /\b(semi ?nov[oa]s?|usad[oa]s?|recondicionad[oa]s?|vitrine|open ?box|refurb\w*|mostruario|reembalad[oa])\b/.test(normalizar(`${nome} ${categoria || ''}`));
}

export interface Garantia {
  meses: number | null;
  dias: number;
  /** "12 meses", "3 meses", "90 dias" */
  texto: string;
  validaAte: Date;
  /** true quando o prazo veio da escolha do vendedor, e não da regra automática */
  escolhido?: boolean;
}

/** Prazos que o vendedor pode escolher no certificado (confirmação antes de imprimir). */
export const PRAZOS_GARANTIA = [3, 6, 12] as const;
export type PrazoGarantia = (typeof PRAZOS_GARANTIA)[number];

export function prazoGarantiaValido(v: unknown): v is PrazoGarantia {
  return PRAZOS_GARANTIA.includes(v as PrazoGarantia);
}

/**
 * Prazo de garantia do item.
 *
 * Manda primeiro o que o VENDEDOR escolheu na hora de imprimir o certificado
 * (`escolhidoMeses`: 3, 6 ou 12) — é ele que está com o cliente e sabe o que foi
 * combinado. Sem escolha, vale a regra da loja: aparelho com certificado 12 meses
 * (novo) / 3 meses (seminovo); seminovo em geral 3 meses; o resto, o cadastro do produto.
 */
export function garantiaDoItem(
  dataVenda: Date,
  tipo: TipoCertificado | null,
  seminovo: boolean,
  garantiaDiasCadastro: number | null | undefined,
  escolhidoMeses?: number | null,
): Garantia {
  let meses: number | null = null;
  let dias = 0;
  const mesesExplicitos = typeof escolhidoMeses === 'number' && Number.isInteger(escolhidoMeses) && escolhidoMeses > 0 && escolhidoMeses <= 120;
  if (mesesExplicitos) meses = escolhidoMeses;
  else if (tipo) meses = seminovo ? GARANTIA_SEMINOVO_MESES : GARANTIA_NOVO_MESES;
  else if (seminovo) meses = GARANTIA_SEMINOVO_MESES;
  else {
    dias = Math.max(0, garantiaDiasCadastro ?? 90);
    if (dias && dias % 30 === 0) meses = dias / 30;
  }
  const validaAte = meses !== null ? somarPrazo(dataVenda, meses, 'MESES') : somarPrazo(dataVenda, dias, 'DIAS');
  if (meses !== null) dias = Math.round((validaAte.getTime() - new Date(dataVenda).getTime()) / 86400000);
  const texto = meses !== null ? textoPrazo(meses, 'MESES') : dias ? textoPrazo(dias, 'DIAS') : 'sem garantia';
  const escolhido = typeof escolhidoMeses === 'number' && Number.isInteger(escolhidoMeses) && escolhidoMeses > 0 && escolhidoMeses <= 120;
  return { meses, dias, texto, validaAte, escolhido };
}

function garantiaCalculada(dataVenda: Date, prazo: PrazoSalvo, escolhido: boolean): Garantia {
  const validaAte = somarPrazo(dataVenda, prazo.valor, prazo.unidade);
  const dias = prazo.unidade === 'DIAS' ? prazo.valor : Math.max(0, Math.round((validaAte.getTime() - new Date(dataVenda).getTime()) / 86400000));
  return {
    meses: prazo.unidade === 'MESES' ? prazo.valor : null,
    dias,
    texto: textoPrazo(prazo.valor, prazo.unidade),
    validaAte,
    escolhido,
  };
}

/**
 * Prazo que entra no PDF, no certificado e no "até dd/mm/aaaa".
 *
 * 1. Prazo gravado no item (meses ou dias).
 * 2. `garantiaMeses` já confirmado no item.
 * 3. Prazo geral gravado na venda, quando o item não tem o seu.
 * 4. Nada gravado (venda antiga): a regra de hoje. Item comum continua em 3 meses.
 */
export function resolverGarantia(opts: {
  dataVenda: Date;
  item: { garantiaValor?: number | null; garantiaUnidade?: string | null; garantiaMeses?: number | null };
  venda?: { garantiaValor?: number | null; garantiaUnidade?: string | null } | null;
  tipo: TipoCertificado | null;
  seminovo: boolean;
  garantiaDiasCadastro?: number | null;
}): Garantia {
  const doItem = prazoSalvo(opts.item.garantiaValor, opts.item.garantiaUnidade);
  if (doItem) return garantiaCalculada(opts.dataVenda, doItem, true);
  if (typeof opts.item.garantiaMeses === 'number' && opts.item.garantiaMeses > 0) {
    return garantiaDoItem(opts.dataVenda, opts.tipo, opts.seminovo, opts.garantiaDiasCadastro, opts.item.garantiaMeses);
  }
  const daVenda = opts.venda ? prazoSalvo(opts.venda.garantiaValor, opts.venda.garantiaUnidade) : null;
  if (daVenda) return garantiaCalculada(opts.dataVenda, daVenda, true);
  return garantiaDoItem(opts.dataVenda, opts.tipo, opts.seminovo, opts.garantiaDiasCadastro, null);
}

export interface SugestaoPrazo extends PrazoSalvo {
  /** de onde veio o valor que a tela mostra ao incluir o item */
  origem: 'produto' | 'categoria' | 'loja' | 'cadastro' | 'padrao';
}

/**
 * Prazo sugerido ao emitir a venda.
 * Produto, depois a categoria, depois a regra da loja (máquina nova 12, seminovo 3),
 * depois os dias do cadastro e, por último, o padrão global (3 meses).
 */
export function sugerirPrazo(
  p: {
    nome: string;
    tipo?: string | null;
    garantiaMeses?: number | null;
    garantiaDias?: number | null;
    categoria?: { nome?: string | null; garantiaMeses?: number | null } | null;
  },
  padraoMeses = 3,
): SugestaoPrazo {
  if (p.garantiaMeses && p.garantiaMeses > 0) return { valor: p.garantiaMeses, unidade: 'MESES', origem: 'produto' };
  if (p.categoria?.garantiaMeses && p.categoria.garantiaMeses > 0) return { valor: p.categoria.garantiaMeses, unidade: 'MESES', origem: 'categoria' };
  if (p.tipo === 'S') return { valor: 90, unidade: 'DIAS', origem: 'loja' };
  const tipo = tipoCertificado(p.nome, p.categoria?.nome);
  const seminovo = ehSeminovo(p.nome, p.categoria?.nome);
  if (tipo && !seminovo) return { valor: GARANTIA_NOVO_MESES, unidade: 'MESES', origem: 'loja' };
  if (seminovo) return { valor: GARANTIA_SEMINOVO_MESES, unidade: 'MESES', origem: 'loja' };
  const dias = p.garantiaDias ?? 90;
  if (dias > 0 && dias % 30 === 0 && dias / 30 <= 120) return { valor: dias / 30, unidade: 'MESES', origem: 'cadastro' };
  if (dias > 0) return { valor: Math.min(dias, 3650), unidade: 'DIAS', origem: 'cadastro' };
  const padrao = Number.isInteger(padraoMeses) && padraoMeses >= 1 && padraoMeses <= 120 ? padraoMeses : 3;
  return { valor: padrao, unidade: 'MESES', origem: 'padrao' };
}

type ItemComProduto = {
  descricao: string;
  garantiaValor?: number | null;
  garantiaUnidade?: string | null;
  garantiaMeses?: number | null;
  produto?: {
    tipo?: string | null;
    garantiaDias?: number | null;
    categoria?: { nome?: string | null } | null;
  } | null;
};

/** Prazo efetivo de um item já carregado com o produto (PDF, impressão e documentos). */
export function garantiaDoItemDaVenda(
  venda: { data: Date; garantiaValor?: number | null; garantiaUnidade?: string | null },
  item: ItemComProduto,
): Garantia {
  const p = item.produto;
  const servico = p?.tipo === 'S';
  const categoria = p?.categoria?.nome ?? null;
  const tipo = servico ? null : tipoCertificado(item.descricao, categoria);
  const seminovo = !servico && ehSeminovo(item.descricao, categoria);
  return resolverGarantia({
    dataVenda: venda.data,
    item,
    venda,
    tipo,
    seminovo,
    garantiaDiasCadastro: servico ? 90 : p?.garantiaDias,
  });
}

export function unidadeDaGarantia(g: Garantia): UnidadeGarantia {
  return g.meses != null ? 'MESES' : 'DIAS';
}
