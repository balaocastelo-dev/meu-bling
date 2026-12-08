/**
 * Verificação da NF-e/NFC-e ANTES de gerar: em vez de um erro genérico, devolve a lista
 * completa do que falta, cada item com a tela onde se corrige (`acoes[].rota`, rota do frontend).
 *
 * nivel "erro"  → impede gerar a nota (a SEFAZ rejeitaria ou o XML nem sai)
 * nivel "aviso" → dá para emitir, mas vale conferir
 */
import { somenteDigitos } from '../../lib/util.js';
import { ncmVigente } from '../robo-nf/ncm.js';
import type { Db } from './nfe.js';

export interface AcaoPendencia {
  rotulo: string;
  /** rota do frontend (ex.: /contatos/12/editar) */
  rota: string;
}
export interface PendenciaNfe {
  nivel: 'erro' | 'aviso';
  codigo: string;
  /** onde está o problema: empresa, cliente, item, venda, configuração */
  grupo: 'EMPRESA' | 'CONFIGURACAO' | 'CLIENTE' | 'ITENS' | 'DOCUMENTO';
  titulo: string;
  detalhe?: string;
  acoes?: AcaoPendencia[];
  /** NCM sugerido pelo robô de NF: a tela mostra o botão "Confirmar NCM" (um clique) */
  confirmarNcm?: { produtoId: number; ncm: string; produto: string };
  /** linha livre cuja descrição bate com produto(s) cadastrado(s): a tela mostra "Vincular ao produto X" (um clique) */
  vincularProduto?: { tipo: 'VENDA' | 'OS'; itemId: number; candidatos: { produtoId: number; nome: string }[] };
  /** linha livre sem produto cadastrado: a tela mostra "Cadastrar produto aqui" (cadastro rápido na própria pendência) */
  cadastroRapido?: { tipo: 'VENDA' | 'OS'; itemId: number; descricao: string };
}
export interface ResultadoChecagem {
  podeEmitir: boolean;
  modelo: 55 | 65;
  erros: number;
  avisos: number;
  pendencias: PendenciaNfe[];
  /** o que já está certo (para a tela mostrar o checklist completo) */
  ok: string[];
  resumo: { cliente: string; itensNota: number; proximoNumero: number; serie: number; ambiente: 'PRODUÇÃO' | 'HOMOLOGAÇÃO'; provedor: string };
  /** linhas livres que o robô vinculou sozinho a um produto cadastrado nesta conferência */
  vinculados?: string[];
}

export interface ItemChecagem {
  produtoId: number | null;
  descricao: string;
  /** id do item da venda/OS (para vincular linha livre a um produto) */
  itemId?: number;
}
export interface ParamsChecagem {
  modelo: 55 | 65;
  contatoId: number;
  itens: ItemChecagem[];
  /** documento de origem, para os links de edição */
  origem: { tipo: 'VENDA' | 'OS'; id: number; numero: number; notaExistente?: { id: number; numero: number; situacao: string } | null };
}

export function cpfValido(v: string): boolean {
  const d = somenteDigitos(v);
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  const calc = (n: number) => {
    let s = 0;
    for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
}
export function cnpjValido(v: string): boolean {
  const d = somenteDigitos(v);
  if (d.length !== 14 || /^(\d)\1+$/.test(d)) return false;
  const calc = (n: number) => {
    const pesos = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const s = pesos.reduce((acc, p, i) => acc + Number(d[i]) * p, 0);
    const r = s % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(d[12]) && calc(13) === Number(d[13]);
}

const vazio = (v: string | null | undefined) => !v || !String(v).trim();

/** Nome comparável: sem acento, sem diferença de aspas/maiúsculas, espaços juntos. */
export function normalizarNomeProduto(v: string | null | undefined): string {
  return String(v || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[“”″]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export async function verificarNfe(db: Db, p: ParamsChecagem): Promise<ResultadoChecagem> {
  const pend: PendenciaNfe[] = [];
  const ok: string[] = [];
  const nfce = p.modelo === 65;
  const rotaOrigem = p.origem.tipo === 'VENDA' ? `/vendas/${p.origem.id}/editar` : `/ordens-servico/${p.origem.id}/editar`;
  const nomeOrigem = p.origem.tipo === 'VENDA' ? `a venda nº ${p.origem.numero}` : `a OS nº ${p.origem.numero}`;
