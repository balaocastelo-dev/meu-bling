/**
 * Regras de negócio das vendas: cálculo de totais, montagem dos itens/parcelas,
 * handlers das ações do motor de situações (estoque, contas, comissões, reserva, NF-e).
 */
import { prisma, type Tx } from '../../lib/prisma.js';
import { TRANSACAO_VENDA } from '../../lib/transacao-venda.js';
import { AppError, NotFound } from '../../lib/errors.js';
import { faltasCadastroCliente } from '../comum/cadastro-cliente.js';
import { mensagemPendencias, verificarNfe } from '../comum/nfe-checagem.js';
import { arredondar, competenciaDe, proximoNumero } from '../../lib/util.js';
import { executarAcoes, historico, mudarSituacao, situacaoInicial, situacoesPermitidas, type Acao, type ContextoAcao, type Modulo } from '../../core/situacoes.js';
import { eventos } from '../../core/eventos.js';
import { linkPublico, tokenPublico } from '../publico/token.js';
import { depositoPadraoId, liberarReservas, movimentarEstoque, movimentaEstoque, reservarItens, reservasAtivas } from '../comum/estoque.js';
import { acaoEstornarContas as compraEstornarContas, acaoEstornarEstoque as compraEstornarEstoque, acaoLancarContas as compraLancarContas, acaoLancarEstoque as compraLancarEstoque, alocarComprasParaVenda, desalocarComprasDaVenda, marcarCompraVendida } from '../compras/service.js';
import { cancelarComissoes, cancelarContasReceber, categoriaPadraoId, lerContasPermitidas, recriarComissoes, type ComissaoNova } from '../comum/financeiro.js';
import { criarNotaPendente } from '../comum/nfe.js';
import { hojeMeioDia } from '../comum/datas.js';
import { estornarCarneVenda, lancarCarneVenda, TIPO_CARNE } from '../carnes/service.js';
import { estornarCreditoBancarioVenda, formaCreditoBancario, lancarCreditoBancarioVenda, OBS_PAGO_COM_CREDITO, TIPO_CREDITO_BANCARIO } from '../emprestimos/credito.js';
import { carregarCfgCustos, custosVenda, type CfgCustos, type VendaParaCusto } from '../comum/custos-venda.js';
import { comissoesDeAnuncio } from '../anuncios/comissao.js';
import { vendedorDoUsuario } from '../comum/vendedores.js';
import { anunciosDaOrigem } from '../anuncios/origem.js';
import { baixarContaPagar, baixarContaReceber, saldoContaPagar, saldoContaReceber } from '../financeiro/service.js';
import { estornarSaidasDaVenda, resumoCaixaDaVenda, sincronizarSaidasDaVenda } from './saidas.js';
import { marcaCompraDaVenda, obsCompraPagaAoFinalizar } from '../comum/compra-venda.js';
import { promoverPapel } from '../comum/papel-contato.js';
import type { ItemInput, ParcelaInput, TipoVenda, VendaInput } from './schemas.js';
import { garantiaDoItemDaVenda, unidadeDaGarantia } from '../documentos/classificar.js';
import { prazoSalvo, type PrazoGarantia } from '../documentos/prazo.js';

export { marcaCompraDaVenda, obsCompraPagaAoFinalizar };

type Db = Tx | typeof prisma;

/** Módulo do motor de situações conforme o tipo do registro (orçamento tem situações próprias). */
export function moduloDe(tipo: string): Modulo {
  return tipo === 'ORCAMENTO' ? 'ORCAMENTO' : 'VENDA';
}
/** Nome da sequência de numeração por tipo. */
export function sequenciaDe(tipo: TipoVenda | string) {
  return tipo === 'ORCAMENTO' ? 'ORCAMENTO' : 'VENDA';
}

// ---------------------------------------------------------------- includes
export const includeLista = {
  contato: { select: { id: true, nome: true, fantasia: true, documento: true, celular: true, telefone: true, email: true, logradouro: true, numero: true, bairro: true, municipio: true, uf: true, cep: true } },
  vendedor: { select: { id: true, nome: true } },
  situacao: { select: { id: true, nome: true, cor: true, final: true, cancelamento: true } },
  nota: { select: { id: true, numero: true, serie: true, modelo: true, situacao: true, chave: true } },
} as const;

export const includeCompleto = {
  ...includeLista,
  contato: true,
  transportadora: { select: { id: true, nome: true, documento: true } },
  deposito: { select: { id: true, nome: true } },
  categoriaFinanceira: { select: { id: true, nome: true } },
  itens: { orderBy: { ordem: 'asc' as const }, include: { produto: { select: { id: true, nome: true, codigo: true, tipo: true, controlaEstoque: true, unidade: true, ncm: true, imagemUrl: true, prontaEntrega: true, garantiaDias: true, garantiaMeses: true, categoria: { select: { id: true, nome: true, garantiaMeses: true } } } } } },
  parcelas: {
    orderBy: { numero: 'asc' as const },
    include: {
      formaPagamento: { select: { id: true, nome: true, tipo: true, codigoFiscal: true } },
      contaReceber: { select: { id: true, situacao: true, valorRecebido: true, valor: true, vencimento: true, dataRecebimento: true } },
    },
  },
  comissoes: { include: { vendedor: { select: { id: true, nome: true } } } },
  orcamento: { select: { id: true, numero: true } },
  vendaGerada: { select: { id: true, numero: true } },
} as const;

export async function carregarVenda(db: Db, id: number) {
  const v = await db.venda.findUnique({ where: { id }, include: includeCompleto });
  if (!v) throw new NotFound('Venda');
  return v;
}

/** Venda completa + histórico + situações permitidas (resposta de GET /vendas/:id). */
export async function vendaCompleta(id: number) {
  const v = await carregarVenda(prisma, id);
  const modulo = moduloDe(v.tipo);
  const [hist, permitidasCfg] = await Promise.all([historico(modulo, id), situacoesPermitidas(modulo, v.situacaoId)]);
  // venda pode ser finalizada a partir de qualquer situação: "Fechada" sempre aparece como destino
  let permitidas = permitidasCfg;
  if (modulo === 'VENDA') {
    const fechada = await situacaoFinalizar().catch(() => null);
    if (fechada && fechada.id !== v.situacaoId && !permitidas.some((s) => s.id === fechada.id)) permitidas = [...permitidas, fechada].sort((a, b) => a.ordem - b.ordem);
  }
  const pendencias = modulo === 'VENDA' ? pendenciasFinalizacao(v as any) : [];
  const caixa = v.tipo === 'PEDIDO' ? await resumoCaixaDaVenda(prisma, id) : null;
  const faltasCadastro = faltasCadastroCliente(v.contato);
  const itens = v.itens.map((i) => {
    const g = garantiaDoItemDaVenda(v, i);
    return {
      ...i,
      garantiaEfetiva: {
        valor: g.meses ?? g.dias,
        unidade: unidadeDaGarantia(g),
        texto: g.texto,
        validaAte: g.validaAte,
        salva: !!(i.garantiaValor || i.garantiaMeses || v.garantiaValor),
      },
    };
  });
  return { ...v, itens, fechamento: fechamentoVenda(v, await carregarCfgCustos()), caixa, historico: hist, situacoesPermitidas: permitidas.map((s) => ({ id: s.id, nome: s.nome, cor: s.cor })), finalizacao: { podeFinalizar: !pendencias.length, pendencias }, cadastroIncompleto: faltasCadastro.length > 0, faltasCadastro, tokenPublico: tokenPublico('venda', id), linkPublico: linkPublico('venda', id) };
}

/**
 * Fechamento interno da venda (ADMIN/GERENTE): custo dos produtos (informado pelo vendedor ou do cadastro)
 * + logística. Nunca vai para impressão, PDF, link público, e-mail ou WhatsApp.
 */
export function fechamentoVenda(
  v: Omit<VendaParaCusto, 'itens'> & { itens: { custoUnitario: number; quantidade: number; custoInformado?: boolean; produtoId?: number | null }[] },
  cfg: CfgCustos,
) {
  // custo completo: produto + imposto + taxa de cartão + frete (mesma regra do DRE e dos dashboards)
  const c = custosVenda(v, cfg);
  return {
    custoProdutos: c.produto,
    custoProdutoEstimado: c.produtoEstimado,
    custoProdutoPct: c.produtoPct,
    imposto: c.imposto,
    impostoPct: c.impostoPct,
    taxaCartao: c.taxaCartao,
    taxaCartaoPct: c.taxaCartaoPct,
    parcelasCartao: c.parcelasCartao,
    frete: c.frete,
    custoLogistica: c.frete,
    custoTotal: c.total,
    lucro: c.lucro,
    margemPct: c.margemPct,
    itensSemCusto: v.itens.filter((i) => !i.custoUnitario).length,
    itensCustoInformado: v.itens.filter((i) => i.custoInformado).length,
  };
}

// ---------------------------------------------------------------- cálculo
export interface ItemCalculado {
  produtoId: number | null;
  codigo: string | null;
  descricao: string;
  unidade: string;
  quantidade: number;
  valorUnitario: number;
  desconto: number;
  total: number;
  custoUnitario: number;
  custoInformado: boolean;
  comissaoPct: number;
  comissaoValor: number;
  ordem: number;
  numeroSerie: string | null;
  garantiaValor: number | null;
  garantiaUnidade: string | null;
  garantiaMeses: number | null;
}

/** Prazo explícito do item, ou o que já estava em garantiaMeses. Não inventa prazo. */
export function camposPrazoItem(i: { garantiaValor?: number | null; garantiaUnidade?: string | null; garantiaMeses?: number | null }): {
  garantiaValor: number | null;
  garantiaUnidade: string | null;
  garantiaMeses: number | null;
} {
  const explicito = prazoSalvo(i.garantiaValor, i.garantiaUnidade);
  if (explicito) {
    return { garantiaValor: explicito.valor, garantiaUnidade: explicito.unidade, garantiaMeses: explicito.unidade === 'MESES' ? explicito.valor : null };
  }
  const meses = typeof i.garantiaMeses === 'number' && Number.isInteger(i.garantiaMeses) && i.garantiaMeses > 0 && i.garantiaMeses <= 120 ? i.garantiaMeses : null;
  return { garantiaValor: null, garantiaUnidade: null, garantiaMeses: meses };
}

export function prazoInformado(valor: number | null | undefined, unidade: string | null | undefined): PrazoGarantia | null {
  if ((valor === null || valor === undefined) && (unidade === null || unidade === undefined)) return null;
  const p = prazoSalvo(valor, unidade);
  if (!p) throw new AppError('Prazo de garantia inválido. Use meses (1 a 120) ou dias (1 a 3650).', 422, 'GARANTIA');
  return p;
}

function comPrazoGeral<T extends { garantiaValor: number | null; garantiaUnidade: string | null; garantiaMeses: number | null }>(itens: T[], geral: PrazoGarantia | null): T[] {
  if (!geral) return itens;
  const campos = camposPrazoItem({ garantiaValor: geral.valor, garantiaUnidade: geral.unidade });
  return itens.map((i) => (i.garantiaValor || i.garantiaMeses ? i : { ...i, ...campos }));
}

export interface TotaisVenda {
  totalProdutos: number;
  descontoCalculado: number;
  total: number;
  custoTotal: number;
}

/**
 * Monta os itens com dados do produto (custo, descrição, unidade) e calcula os totais.
 * `comissaoPct` default = comissão padrão do vendedor.
 */
export async function montarItens(db: Db, itens: ItemInput[], comissaoPadraoPct: number): Promise<ItemCalculado[]> {
  const ids = [...new Set(itens.map((i) => i.produtoId).filter((x): x is number => !!x))];
  const produtos = ids.length ? await db.produto.findMany({ where: { id: { in: ids } } }) : [];
  const mapa = new Map(produtos.map((p) => [p.id, p]));
  // linha digitada com o nome exato de um produto ativo: vincula ao cadastro (senão não baixa estoque nem sai na NF)
  const livres = [...new Set(itens.filter((i) => !i.produtoId && i.descricao?.trim()).map((i) => i.descricao!.trim()))];
  const porNome = new Map<string, (typeof produtos)[number]>();
  if (livres.length) {
    const variantes = [...new Set(livres.flatMap((d) => [d, d.toUpperCase()]))];
    const achados = await db.produto.findMany({ where: { ativo: true, nome: { in: variantes } } });
    for (const p of achados) if (!porNome.has(p.nome.trim().toUpperCase())) porNome.set(p.nome.trim().toUpperCase(), p);
  }
  return itens.map((i, idx) => {
    const p = i.produtoId ? mapa.get(i.produtoId) : i.descricao?.trim() ? porNome.get(i.descricao.trim().toUpperCase()) : undefined;
    if (i.produtoId && !p) throw new AppError(`Produto ${i.produtoId} do item ${idx + 1} não encontrado.`, 422, 'PRODUTO');
    const descricao = (i.descricao || p?.nome || '').trim();
    if (!descricao) throw new AppError(`Item ${idx + 1}: informe a descrição ou o produto.`, 422, 'ITEM');
    const quantidade = i.quantidade;
    const valorUnitario = i.valorUnitario ?? p?.preco ?? 0;
    const desconto = arredondar(i.desconto || 0);
    const total = arredondar(quantidade * valorUnitario - desconto);
    if (total < 0) throw new AppError(`Item ${idx + 1}: desconto maior que o valor do item.`, 422, 'ITEM');
    const comissaoPct = i.comissaoPct ?? comissaoPadraoPct ?? 0;
    const temPrazo = i.garantiaValor != null || i.garantiaUnidade != null;
    if (temPrazo && !prazoSalvo(i.garantiaValor, i.garantiaUnidade)) {
      throw new AppError(`Item ${idx + 1}: prazo de garantia inválido. Use meses (1 a 120) ou dias (1 a 3650).`, 422, 'GARANTIA');
    }
    return {
      produtoId: p?.id ?? null,
      codigo: i.codigo ?? p?.codigo ?? null,
      descricao,
      unidade: i.unidade || p?.unidade || 'UN',
      quantidade,
      valorUnitario,
      desconto,
      total,
      custoUnitario: i.custoUnitario ?? p?.precoCusto ?? 0,
      custoInformado: i.custoUnitario !== null && i.custoUnitario !== undefined,
      comissaoPct,
      comissaoValor: arredondar(total * (comissaoPct / 100)),
      numeroSerie: i.numeroSerie || null,
      anuncioId: i.anuncioId ?? null,
      ordem: idx,
      ...camposPrazoItem(i),
    };
  });
}

export function calcularTotais(itens: ItemCalculado[], v: { descontoTipo: string; descontoValor: number; frete: number; outrasDespesas: number }): TotaisVenda {
  const totalProdutos = arredondar(itens.reduce((s, i) => s + i.total, 0));
  const descontoCalculado = v.descontoTipo === 'PERCENTUAL' ? arredondar(totalProdutos * (v.descontoValor / 100)) : arredondar(v.descontoValor);
  if (descontoCalculado > totalProdutos) throw new AppError('Desconto maior que o total dos produtos.', 422, 'DESCONTO');
  const total = arredondar(totalProdutos - descontoCalculado + (v.frete || 0) + (v.outrasDespesas || 0));
  const custoTotal = arredondar(itens.reduce((s, i) => s + i.custoUnitario * i.quantidade, 0));
  return { totalProdutos, descontoCalculado, total, custoTotal };
}

/** Monta as parcelas; se vazio cria 1 à vista com o total. Valida a soma (tolerância 1 centavo e ajusta a última). */
export async function montarParcelas(db: Db, parcelas: ParcelaInput[], total: number, dataBase: Date) {
  if (!parcelas.length) {
    const fp = await db.formaPagamento.findFirst({ where: { ativo: true }, orderBy: { id: 'asc' } });
    return [{ numero: 1, dataVencimento: dataBase, valor: total, formaPagamentoId: fp?.id ?? null, observacoes: null as string | null, parcelasCartao: null as number | null, creditoPagador: null as string | null }];
  }
  const lista = parcelas.map((p, i) => ({
    numero: i + 1,
    dataVencimento: p.dataVencimento || dataBase,
    valor: arredondar(p.valor),
    formaPagamentoId: p.formaPagamentoId ?? null,
    observacoes: p.observacoes ?? null,
    parcelasCartao: p.parcelasCartao ?? null,
    creditoPagador: p.creditoPagador ?? null,
  }));
  const soma = arredondar(lista.reduce((s, p) => s + p.valor, 0));
  const diff = arredondar(total - soma);
  if (Math.abs(diff) > 0.05) {
    throw new AppError(`A soma das parcelas (${soma.toFixed(2)}) difere do total da venda (${total.toFixed(2)}).`, 422, 'PARCELAS', { soma, total });
  }
  if (diff !== 0) lista[lista.length - 1].valor = arredondar(lista[lista.length - 1].valor + diff);
  return lista;
}

/** Gera parcelas iguais (não salva). */
export function gerarParcelas(total: number, quantidade: number, primeiroVencimento: Date, intervaloDias: number, formaPagamentoId: number | null) {
  const base = Math.floor((total / quantidade) * 100) / 100;
  const parcelas = [];
  let acumulado = 0;
  for (let i = 0; i < quantidade; i++) {
    const venc = new Date(primeiroVencimento);
    venc.setDate(venc.getDate() + intervaloDias * i);
    const valor = i === quantidade - 1 ? arredondar(total - acumulado) : base;
    acumulado = arredondar(acumulado + valor);
    parcelas.push({ numero: i + 1, dataVencimento: venc, valor, formaPagamentoId, observacoes: null });
  }
  return parcelas;
}

/** Vendedor + comissão padrão (vendedorId pode ser nulo). */
export async function comissaoPadraoVendedor(db: Db, vendedorId: number | null | undefined) {
  if (!vendedorId) return 0;
  const v = await db.vendedor.findUnique({ where: { id: vendedorId } });
  if (!v) throw new AppError('Vendedor não encontrado.', 422, 'VENDEDOR');
  return v.comissaoPadraoPct;
}

/** Prepara os dados (itens, parcelas, totais) de um body validado. */
export async function prepararVenda(db: Db, body: VendaInput) {
  const achado = await db.contato.findUnique({ where: { id: body.contatoId } });
  if (!achado) throw new AppError('Cliente não encontrado.', 422, 'CONTATO');
  const contato = await promoverPapel(db, achado, 'CLIENTE');
  const comissaoPadrao = await comissaoPadraoVendedor(db, body.vendedorId);
  const garantia = prazoInformado(body.garantiaValor, body.garantiaUnidade);
  const itens = comPrazoGeral(await montarItens(db, body.itens, comissaoPadrao), garantia);
  const totais = calcularTotais(itens, body);
  const data = body.data || hojeMeioDia();
  const parcelas = await montarParcelas(db, body.parcelas, totais.total, data);
  return { contato, itens, totais, parcelas, data, garantia };
}

/** Orçamento não movimenta estoque/financeiro nem emite nota: lança 422 se tentarem. */
export function exigirPedido(v: { tipo: string }, acao: string) {
  if (v.tipo === 'ORCAMENTO') throw new AppError(`Orçamento não pode ${acao}. Converta em venda primeiro.`, 422, 'ORCAMENTO');
}

// ---------------------------------------------------------------- cópia (clonar / converter orçamento)
/**
 * Cria um novo registro copiando itens e parcelas de `orig` (custos atualizados pelo produto, vencimentos
 * deslocados a partir de hoje). Usado por "Clonar" e por "Converter orçamento em venda".
 */
export async function copiarVenda(
  tx: Tx,
  orig: Awaited<ReturnType<typeof carregarVenda>>,
  opts: { tipo: TipoVenda; situacaoId?: number | null; usuarioId: number | null; observacoesInternas: string; orcamentoId?: number | null; validade?: Date | null; historicoObs: string; vendedorId?: number | null },
) {
  const modulo = moduloDe(opts.tipo);
  const situacao = opts.situacaoId
    ? await tx.situacao.findFirst({ where: { id: opts.situacaoId, modulo, ativo: true } })
    : await situacaoInicial(modulo, tx);
  if (!situacao) throw new AppError('Situação inválida.', 422, 'SITUACAO');
  const numero = await proximoNumero(sequenciaDe(opts.tipo), tx);
  const hoje = hojeMeioDia();
  const produtos = await tx.produto.findMany({ where: { id: { in: orig.itens.map((i) => i.produtoId).filter((x): x is number => !!x) } } });
  const idsProduto = new Set(produtos.map((p) => p.id));
  const custo = new Map(produtos.map((p) => [p.id, p.precoCusto]));
  const itens = orig.itens.map((i) => ({
    // produto apagado não pode derrubar a conversão: o item segue como avulso
    produtoId: i.produtoId && idsProduto.has(i.produtoId) ? i.produtoId : null,
    codigo: i.codigo,
    descricao: i.descricao,
    unidade: i.unidade,
    quantidade: i.quantidade,
    valorUnitario: i.valorUnitario,
    desconto: i.desconto,
    total: i.total,
    // custo digitado pelo vendedor acompanha a cópia; o do cadastro é atualizado
    custoUnitario: !i.custoInformado && i.produtoId && idsProduto.has(i.produtoId) ? custo.get(i.produtoId) ?? i.custoUnitario : i.custoUnitario,
    custoInformado: i.custoInformado,
    comissaoPct: i.comissaoPct,
    comissaoValor: i.comissaoValor,
    numeroSerie: i.numeroSerie,
    ...camposPrazoItem(i),
    ordem: i.ordem,
  }));
  const custoTotal = arredondar(itens.reduce((s, i) => s + i.custoUnitario * i.quantidade, 0));
  const primeira = orig.parcelas[0]?.dataVencimento ? new Date(orig.parcelas[0].dataVencimento) : new Date(orig.data);
  const formaIds = orig.parcelas.map((p) => p.formaPagamentoId).filter((x): x is number => !!x);
  const formasOk = new Set(formaIds.length ? (await tx.formaPagamento.findMany({ where: { id: { in: formaIds } }, select: { id: true } })).map((f) => f.id) : []);
  const parcelas = orig.parcelas.map((p) => {
    const venc = new Date(hoje);
    venc.setDate(venc.getDate() + Math.max(0, Math.round((new Date(p.dataVencimento).getTime() - primeira.getTime()) / 86400000)));
    return { numero: p.numero, dataVencimento: venc, valor: p.valor, formaPagamentoId: p.formaPagamentoId && formasOk.has(p.formaPagamentoId) ? p.formaPagamentoId : null, observacoes: p.observacoes };
  });
  const v = await tx.venda.create({
    data: {
      tipo: opts.tipo,
      numero,
      data: hoje,
      validade: opts.validade ?? null,
      contatoId: orig.contatoId,
      vendedorId: opts.vendedorId ?? orig.vendedorId,
      situacaoId: situacao.id,
      depositoId: orig.depositoId,
      categoriaFinanceiraId: orig.categoriaFinanceiraId,
      origem: orig.origem,
      totalProdutos: orig.totalProdutos,
      descontoTipo: orig.descontoTipo,
      descontoValor: orig.descontoValor,
      frete: orig.frete,
      outrasDespesas: orig.outrasDespesas,
      total: orig.total,
      custoTotal,
      custoLogistica: orig.custoLogistica,
      garantiaValor: orig.garantiaValor,
      garantiaUnidade: orig.garantiaUnidade,
      observacoes: orig.observacoes,
      observacoesInternas: opts.observacoesInternas,
      transportadoraId: orig.transportadoraId,
      fretePorConta: orig.fretePorConta,
      quantidadeVolumes: orig.quantidadeVolumes,
      pesoBruto: orig.pesoBruto,
      orcamentoId: opts.orcamentoId ?? null,
      itens: { create: itens },
      parcelas: { create: parcelas },
    },
  });
  await tx.historicoSituacao.create({
    data: { entidadeTipo: modulo, entidadeId: v.id, paraSituacaoId: situacao.id, paraSituacao: situacao.nome, usuarioId: opts.usuarioId, observacao: opts.historicoObs },
  });
  return { venda: v, situacao };
}

// ---------------------------------------------------------------- orçamento: aprovar / converter
async function situacaoPorNome(modulo: Modulo, nome: string, db: Db = prisma) {
  return db.situacao.findFirst({ where: { modulo, nome, ativo: true } });
}

/**
 * Marca o orçamento como aprovado pelo cliente (tela, link público ou resposta "APROVAR" no WhatsApp)
 * e move para a situação "Aprovado" (se existir). Idempotente.
 */
export async function aprovarOrcamento(id: number, p: { aprovadoPor?: string | null; observacao?: string | null; usuarioId: number | null }) {
  const v = await prisma.venda.findUnique({ where: { id }, include: { situacao: true, vendaGerada: { select: { id: true, numero: true } } } });
  if (!v) throw new NotFound('Orçamento');
  if (v.tipo !== 'ORCAMENTO') throw new AppError('Este registro não é um orçamento.', 422, 'NAO_ORCAMENTO');
  if (v.vendaGerada) return { jaAprovado: true, convertido: true, vendaGerada: v.vendaGerada, situacao: v.situacao };
  if (v.situacao.cancelamento) throw new AppError(`Orçamento ${v.situacao.nome.toLowerCase()}: reabra-o antes de aprovar.`, 422, 'ORCAMENTO_FECHADO');
  if (v.aprovadoEm) return { jaAprovado: true, convertido: false, vendaGerada: null, situacao: v.situacao };
  await prisma.venda.update({ where: { id }, data: { aprovadoEm: new Date(), aprovadoPor: p.aprovadoPor || null } });
  let situacao = v.situacao;
  const aprovado = await situacaoPorNome('ORCAMENTO', 'Aprovado');
  if (aprovado && aprovado.id !== v.situacaoId) {
    const r = await mudarSituacao({ modulo: 'ORCAMENTO', entidadeId: id, situacaoDestinoId: aprovado.id, usuarioId: p.usuarioId, forcar: true, observacao: `Aprovado${p.aprovadoPor ? ' por ' + p.aprovadoPor : ''}${p.observacao ? ': ' + p.observacao : ''}` });
    situacao = r.situacao;
  }
  return { jaAprovado: false, convertido: false, vendaGerada: null, situacao };
}

/** Situação de orçamento que significa "virou pedido" (o nome do seed é "Convertido em venda"). */
export function situacaoConverteOrcamento(s: { nome?: string | null; cancelamento?: boolean | null } | null | undefined) {
  if (!s?.nome || s.cancelamento) return false;
  return /convert/i.test(s.nome);
}

/** Pedido já gerado por este orçamento (não depende do lado inverso da relação). */
export async function vendaGeradaDoOrcamento(id: number) {
  return prisma.venda.findFirst({ where: { orcamentoId: id, tipo: 'PEDIDO' }, select: { id: true, numero: true } });
}

/**
 * Converte o orçamento em pedido de venda: cria a venda (tipo PEDIDO) com os mesmos itens/parcelas,
 * vincula (venda.orcamentoId) e move o orçamento para "Convertido em venda". Só uma vez por orçamento.
 */
export async function converterOrcamento(id: number, p: { usuarioId: number | null; situacaoId?: number | null }) {
  const orig = await carregarVenda(prisma, id);
  if (orig.tipo !== 'ORCAMENTO') throw new AppError('Este registro não é um orçamento.', 422, 'NAO_ORCAMENTO');
  const jaGerada = orig.vendaGerada ?? (await vendaGeradaDoOrcamento(id));
  if (jaGerada) throw new AppError(`Este orçamento já virou a venda nº ${jaGerada.numero}.`, 422, 'JA_CONVERTIDO', { vendaId: jaGerada.id });
  if (orig.situacao.cancelamento) throw new AppError(`Orçamento ${orig.situacao.nome.toLowerCase()}: reabra-o antes de converter.`, 422, 'ORCAMENTO_FECHADO');
  // sem vendedor, a venda some da lista de quem converteu (vendedor/técnico só veem as próprias)
  const vendedorId = orig.vendedorId ?? (p.usuarioId ? await vendedorDoUsuario(p.usuarioId) : null);
  const { venda, situacao } = await prisma.$transaction(async (tx) => {
    const r = await copiarVenda(tx, orig, {
      tipo: 'PEDIDO',
      situacaoId: p.situacaoId,
      usuarioId: p.usuarioId,
      vendedorId,
      observacoesInternas: [orig.observacoesInternas, `Gerada do orçamento nº ${orig.numero}`].filter(Boolean).join('\n'),
      orcamentoId: orig.id,
      historicoObs: `Venda gerada do orçamento nº ${orig.numero}`,
    });
    if (!orig.aprovadoEm) await tx.venda.update({ where: { id }, data: { aprovadoEm: new Date(), aprovadoPor: 'Conversão em venda' } });
    return r;
  }, TRANSACAO_VENDA);
  const convertido = await situacaoPorNome('ORCAMENTO', 'Convertido em venda');
  if (convertido && convertido.id !== orig.situacaoId) {
    await mudarSituacao({ modulo: 'ORCAMENTO', entidadeId: id, situacaoDestinoId: convertido.id, usuarioId: p.usuarioId, forcar: true, observacao: `Convertido na venda nº ${venda.numero}` });
  }
  eventos.emitir('venda.alterada', { vendaId: venda.id, data: venda.data, tipo: venda.tipo });
  return { venda, situacao };
}

// ---------------------------------------------------------------- transferir vendedor
/**
 * Troca o vendedor do pedido. Se as contas já foram lançadas, refaz as comissões pendentes para o novo
 * vendedor (comissão já PAGA bloqueia) e atualiza o vendedor das contas a receber.
 */
export async function transferirVendedor(id: number, vendedorId: number | null, usuarioId: number | null) {
  const v = await prisma.venda.findUnique({ where: { id }, include: { itens: true, vendedor: true, situacao: true } });
  if (!v) throw new NotFound('Venda');
  const novo = vendedorId ? await prisma.vendedor.findUnique({ where: { id: vendedorId } }) : null;
  if (vendedorId && !novo) throw new AppError('Vendedor não encontrado.', 422, 'VENDEDOR');
  if (v.vendedorId === vendedorId) return { venda: v, alterado: false };
  await prisma.$transaction(async (tx) => {
    await tx.venda.update({ where: { id }, data: { vendedorId } });
    await tx.contaReceber.updateMany({ where: { origemTipo: 'VENDA', origemId: id }, data: { vendedorId } });
    if (v.contasLancadas && v.tipo === 'PEDIDO') {
      const competencia = competenciaDe(v.data);
      const base = arredondar(v.itens.reduce((s, i) => s + (i.comissaoPct > 0 ? i.total : 0), 0));
      const valor = arredondar(v.itens.reduce((s, i) => s + i.comissaoValor, 0));
      const pct = base > 0 ? arredondar((valor / base) * 100, 4) : 0;
      if (vendedorId) {
        await recriarComissoes(tx, { origemTipo: 'VENDA', vendaId: id }, competencia, [{ tipo: 'VENDEDOR', vendedorId, descricao: `Venda nº ${v.numero}`, base, pct, valor }]);
      } else {
        await cancelarComissoes(tx, { origemTipo: 'VENDA', vendaId: id });
      }
    }
    await tx.historicoSituacao.create({
      data: { entidadeTipo: moduloDe(v.tipo), entidadeId: id, deSituacaoId: v.situacaoId, deSituacao: v.situacao.nome, paraSituacaoId: v.situacaoId, paraSituacao: v.situacao.nome, usuarioId, observacao: `Vendedor alterado: ${v.vendedor?.nome || 'nenhum'} → ${novo?.nome || 'nenhum'}` },
    });
  }, TRANSACAO_VENDA);
  eventos.emitir('venda.alterada', { vendaId: id, data: v.data, tipo: v.tipo });
  return { venda: await prisma.venda.findUnique({ where: { id } }), alterado: true };
}

// ---------------------------------------------------------------- AÇÕES (motor de situações)

export async function acaoLancarEstoque(ctx: ContextoAcao) {
  const { tx, entidadeId: id } = ctx;
  const venda = await tx.venda.findUnique({ where: { id }, include: { itens: { include: { produto: true } } } });
  if (!venda) throw new NotFound('Venda');
  if (venda.estoqueLancado) return; // idempotente
  const depositoId = venda.depositoId || (await depositoPadraoId(tx));
  for (const it of venda.itens) {
    if (!it.produtoId || !movimentaEstoque(it.produto)) continue;
    await movimentarEstoque(tx, {
      produtoId: it.produtoId,
      depositoId,
      tipo: 'SAIDA',
      quantidade: it.quantidade,
      custoUnitario: it.custoUnitario,
      origemTipo: 'VENDA',
      origemId: venda.id,
      observacao: `Venda nº ${venda.numero}`,
      usuarioId: ctx.usuarioId,
    });
  }
  await liberarReservas(tx, 'VENDA', venda.id, `Baixa da venda nº ${venda.numero}`, ctx.usuarioId);
  await tx.venda.update({ where: { id }, data: { estoqueLancado: true, depositoId, dataSaida: venda.dataSaida || new Date() } });
  // compra de origem da mercadoria vira "Vendido" automaticamente
  await alocarComprasParaVenda(tx, id, ctx.usuarioId);
}

export async function acaoEstornarEstoque(ctx: ContextoAcao) {
  const { tx, entidadeId: id } = ctx;
  const venda = await tx.venda.findUnique({ where: { id }, include: { itens: { include: { produto: true } } } });
  if (!venda) throw new NotFound('Venda');
  if (!venda.estoqueLancado) return;
  // itens não mudam enquanto o estoque está lançado (PUT bloqueado), então o estorno
  // é a entrada exata dos itens no depósito usado na baixa
  const depositoId = venda.depositoId || (await depositoPadraoId(tx));
  for (const it of venda.itens) {
    if (!it.produtoId || !movimentaEstoque(it.produto)) continue;
    await movimentarEstoque(tx, {
      produtoId: it.produtoId,
      depositoId,
      tipo: 'ENTRADA',
      quantidade: it.quantidade,
      custoUnitario: it.custoUnitario,
      origemTipo: 'VENDA',
      origemId: id,
      observacao: `Estorno venda nº ${venda.numero}`,
      usuarioId: ctx.usuarioId,
    });
  }
  await tx.venda.update({ where: { id }, data: { estoqueLancado: false } });
  await desalocarComprasDaVenda(tx, id, ctx.usuarioId);
}

export async function acaoLancarContas(ctx: ContextoAcao) {
  const { tx, entidadeId: id } = ctx;
  // parcelas COM a forma de pagamento: sem ela o cálculo de custo presume cartão 1x e cobraria uma
  // taxa que não existe — a comissão do anúncio é paga sobre este lucro e tem que bater, centavo a
  // centavo, com o lucro que aparece na tela da venda.
  const venda = await tx.venda.findUnique({ where: { id }, include: { parcelas: { orderBy: { numero: 'asc' }, include: { formaPagamento: true } }, itens: true, vendedor: true } });
  if (!venda) throw new NotFound('Venda');
  if (venda.contasLancadas) return;
  const categoriaId = venda.categoriaFinanceiraId || (await categoriaPadraoId(tx, 'Venda de produtos', 'RECEITA', 'RECEITA_BRUTA'));
  const competencia = competenciaDe(venda.data);
  const n = venda.parcelas.length;
  for (const p of venda.parcelas) {
    if (p.contaReceberId) {
      // reativa conta cancelada anteriormente (re-lançamento)
      await tx.contaReceber.update({ where: { id: p.contaReceberId }, data: { situacao: 'ABERTO', valor: p.valor, vencimento: p.dataVencimento, formaPagamentoId: p.formaPagamentoId } });
      continue;
    }
    const cr = await tx.contaReceber.create({
      data: {
        contatoId: venda.contatoId,
        vendedorId: venda.vendedorId,
        descricao: `Venda nº ${venda.numero} (${p.numero}/${n})`,
        dataEmissao: venda.data,
        vencimento: p.dataVencimento,
        competencia,
        valor: p.valor,
        situacao: 'ABERTO',
        formaPagamentoId: p.formaPagamentoId,
        categoriaId,
        origemTipo: 'VENDA',
        origemId: venda.id,
        parcela: `${p.numero}/${n}`,
        observacoes: p.observacoes,
      },
    });
    await tx.vendaParcela.update({ where: { id: p.id }, data: { contaReceberId: cr.id } });
  }
  // comissões: a normal do vendedor + o pagamento extra dos anúncios da vitrine da equipe.
  // As duas vão na MESMA chamada porque recriarComissoes apaga e recria tudo da origem.
  const comissoes: ComissaoNova[] = [];
  if (venda.vendedorId) {
    const base = arredondar(venda.itens.reduce((s, i) => s + (i.comissaoPct > 0 ? i.total : 0), 0));
    const valor = arredondar(venda.itens.reduce((s, i) => s + i.comissaoValor, 0));
    const pct = base > 0 ? arredondar((valor / base) * 100, 4) : 0;
    comissoes.push({ tipo: 'VENDEDOR', vendedorId: venda.vendedorId, descricao: `Venda nº ${venda.numero}`, base, pct, valor });
  }
  const anuncios = await anunciosDaOrigem(tx as any, venda);
  if (anuncios.porId.size) {
    const f = fechamentoVenda(venda as any, await carregarCfgCustos(false, tx));
    comissoes.push(
      ...comissoesDeAnuncio({
        itens: venda.itens.map((i) => ({ total: i.total, custo: arredondar(i.custoUnitario * i.quantidade), anuncioId: i.anuncioId })),
        receitaTotal: venda.total,
        custoTotal: f.custoTotal,
        custoProdutos: f.custoProdutos,
        anuncioDaOrigem: anuncios.daOrigem,
        anunciosPorId: anuncios.porId,
        descricaoOrigem: `Venda nº ${venda.numero}`,
      }),
    );
  }
  if (comissoes.length) await recriarComissoes(tx, { origemTipo: 'VENDA', vendaId: venda.id }, competencia, comissoes);
  await tx.venda.update({ where: { id }, data: { contasLancadas: true } });
  // parcelas pagas com "Crédito bancário" (Lumicred) viram empréstimo: dinheiro no banco, devolução no contas a pagar
  await lancarCreditoBancarioVenda(tx, id);
  // parcelas na forma "Carnê" viram o carnê próprio (PIX no Cora) com juros pelo risco do cliente
  await lancarCarneVenda(tx, id);
  // custo real, frete informado e previsão de DAS. Quem vai receber na mesma transação adia:
  // a taxa só existe depois que o dinheiro entra, e lançar duas vezes varria o caixa à toa.
  if (!ctx.extras?.adiarSaidas) await sincronizarSaidasDaVenda(tx, id);
}

export async function acaoEstornarContas(ctx: ContextoAcao) {
  const { tx, entidadeId: id } = ctx;
  const venda = await tx.venda.findUnique({ where: { id } });
  if (!venda) throw new NotFound('Venda');
  if (!venda.contasLancadas) return;
  // recebimentos automáticos ("pago na hora") são desfeitos junto; baixas manuais continuam bloqueando
  await desfazerRecebimentoPagoNaHora(tx, id);
  // custo, frete, taxa e a parte desta venda na previsão de DAS
  await estornarSaidasDaVenda(tx, id);
  // crédito bancário: cancela a operação (bloqueia se o credor já foi pago)
  await estornarCreditoBancarioVenda(tx, id);
  await estornarCarneVenda(tx, id);
  await cancelarContasReceber(tx, 'VENDA', id);
  await cancelarComissoes(tx, { origemTipo: 'VENDA', vendaId: id });
  await tx.venda.update({ where: { id }, data: { contasLancadas: false } });
}

// ---------------------------------------------------------------- venda paga na hora → caixa
/** Formas de pagamento em que o cliente paga no ato da venda (o dinheiro entra no caixa na hora). */
export const TIPOS_PAGO_NA_HORA = ['DINHEIRO', 'PIX', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'TRANSFERENCIA'];
/** Marca do movimento de caixa criado automaticamente pela venda (permite desfazer sozinho ao editar/cancelar). */
export const OBS_PAGO_NA_HORA = 'Recebido automaticamente: pago na hora da venda';

/**
 * Conta financeira que recebe as vendas pagas na hora: a da configuração `vendas.contaRecebimentoId`;
 * senão a conta padrão (banco primeiro — a loja usa pouco o caixa físico); senão o caixa mais usado.
 */
export async function contaRecebimentoVendaId(db: Db): Promise<number | null> {
  const cfg = await db.configuracao.findUnique({ where: { chave: 'vendas.contaRecebimentoId' } });
  if (cfg && Number(cfg.valor)) {
    const c = await db.contaFinanceira.findFirst({ where: { id: Number(cfg.valor), ativo: true }, select: { id: true } });
    if (c) return c.id;
  }
  const padraoBanco = await db.contaFinanceira.findFirst({ where: { ativo: true, padrao: true }, orderBy: [{ tipo: 'asc' }, { id: 'asc' }], select: { id: true } });
  if (padraoBanco) return padraoBanco.id;
  const caixas = await db.contaFinanceira.findMany({ where: { ativo: true, tipo: 'CAIXA' }, select: { id: true } });
  if (caixas.length) {
    const uso = await db.movimentoFinanceiro.groupBy({ by: ['contaFinanceiraId'], where: { contaFinanceiraId: { in: caixas.map((c) => c.id) } }, _count: { _all: true } });
    uso.sort((a, b) => b._count._all - a._count._all);
    return uso[0]?.contaFinanceiraId ?? caixas[0].id;
  }
  const padrao = await db.contaFinanceira.findFirst({ where: { ativo: true }, orderBy: [{ padrao: 'desc' }, { id: 'asc' }], select: { id: true } });
  return padrao?.id ?? null;
}

/**
 * Venda paga na hora (dinheiro, PIX, cartão, transferência): lança as contas a receber e já dá baixa
 * dessas parcelas no caixa, na data da venda. Crediário/boleto ficam em aberto no contas a receber.
 * Idempotente: parcela já recebida não é baixada de novo. Orçamento e venda cancelada são ignorados.
 */
export async function receberVendaPagaNaHora(tx: Tx, vendaId: number, usuarioId: number | null = null, opts: { mesmoComContasLancadas?: boolean } = {}) {
  const venda = await tx.venda.findUnique({
    where: { id: vendaId },
    include: { situacao: true, parcelas: { include: { formaPagamento: true }, orderBy: { numero: 'asc' } } },
  });
  if (!venda || venda.tipo !== 'PEDIDO' || venda.situacao.cancelamento) return 0;
  // contas já lançadas: alguém já decidiu o recebimento (ex.: deixou o cartão em aberto ao finalizar) — não refaz sozinho
  if (venda.contasLancadas && !opts.mesmoComContasLancadas) return 0;
  const pagas = venda.parcelas.filter((p) => p.valor > 0 && p.formaPagamento && TIPOS_PAGO_NA_HORA.includes(p.formaPagamento.tipo));
  if (!pagas.length) return 0;
  if (!venda.contasLancadas) {
    await acaoLancarContas({ modulo: 'VENDA', entidadeId: vendaId, tx, usuarioId, situacaoOrigemId: venda.situacaoId, situacaoDestinoId: venda.situacaoId, extras: { adiarSaidas: true } });
  }
  const contaPadrao = await contaRecebimentoVendaId(tx);
  const parcelas = await tx.vendaParcela.findMany({ where: { id: { in: pagas.map((p) => p.id) } }, include: { contaReceber: true, formaPagamento: { include: { contaFinanceira: { select: { id: true, ativo: true } } } } } });
  let baixadas = 0;
  for (const p of parcelas) {
    const cr = p.contaReceber;
    if (!cr || !['ABERTO', 'PARCIAL'].includes(cr.situacao)) continue;
    const saldo = saldoContaReceber(cr);
    if (saldo < 0.01) continue;
    // banco da forma de pagamento (ex.: cartão → SumUp, PIX → Cora); senão a conta padrão
    const contaDaForma = p.formaPagamento?.contaFinanceira?.ativo ? p.formaPagamento.contaFinanceira.id : null;
    const contaId = contaDaForma || contaPadrao;
    if (!contaId) continue;
    await baixarComTaxa(tx, { contaReceberId: cr.id, saldo, data: venda.data, contaFinanceiraId: contaId, formaPagamentoId: p.formaPagamentoId });
    baixadas++;
  }
  // com o banco do recebimento já definido, a taxa vira saída e o custo vai para a conta certa
  await sincronizarSaidasDaVenda(tx, vendaId);
  return baixadas;
}

/**
 * Baixa o recebimento pelo valor cheio. A taxa da máquina não é mais desconto do título:
 * sai em seguida como movimento de SAÍDA (TAXA_VENDA), para não ser contada duas vezes.
 */
async function baixarComTaxa(tx: Tx, p: { contaReceberId: number; saldo: number; data: Date; contaFinanceiraId: number; formaPagamentoId: number | null }) {
  await baixarContaReceber(
    { id: p.contaReceberId, valor: arredondar(p.saldo), desconto: 0, data: p.data, contaFinanceiraId: p.contaFinanceiraId, formaPagamentoId: p.formaPagamentoId, observacoes: OBS_PAGO_NA_HORA },
    tx,
  );
}

/** Desfaz só os recebimentos automáticos ("pago na hora") da venda: tira do caixa e volta a conta para aberto. */
export async function desfazerRecebimentoPagoNaHora(tx: Tx, vendaId: number) {
  const contas = await tx.contaReceber.findMany({ where: { origemTipo: 'VENDA', origemId: vendaId } });
  if (!contas.length) return 0;
  const todos = await tx.movimentoFinanceiro.findMany({
    where: { contaReceberId: { in: contas.map((c) => c.id) }, observacoes: OBS_PAGO_NA_HORA },
  });
  const porConta = new Map<number, typeof todos>();
  for (const m of todos) {
    if (!m.contaReceberId) continue;
    const lista = porConta.get(m.contaReceberId) ?? [];
    lista.push(m);
    porConta.set(m.contaReceberId, lista);
  }
  let desfeitos = 0;
  for (const c of contas) {
    const movs = porConta.get(c.id) ?? [];
    if (!movs.length) continue;
    let valorRecebido = c.valorRecebido;
    for (const m of movs) {
      await tx.contaFinanceira.update({ where: { id: m.contaFinanceiraId }, data: { saldoAtual: { decrement: arredondar(m.valor) } } });
      await tx.movimentoFinanceiro.delete({ where: { id: m.id } });
      valorRecebido = arredondar(valorRecebido - m.valor);
      desfeitos++;
    }
    const zerada = valorRecebido < 0.01;
    const observacoes = (c.observacoes || '').split('\n').filter((l) => l !== OBS_PAGO_NA_HORA).join('\n') || null;
    await tx.contaReceber.update({
      where: { id: c.id },
      data: { valorRecebido: zerada ? 0 : valorRecebido, desconto: zerada ? 0 : c.desconto, situacao: zerada ? 'ABERTO' : 'PARCIAL', dataRecebimento: zerada ? null : c.dataRecebimento, observacoes },
    });
  }
  return desfeitos;
}

/** true se a venda tem contas lançadas e TODOS os recebimentos dela são automáticos (pode destravar a edição sozinha). */
export async function soRecebimentoAutomatico(db: Db, vendaId: number) {
  const contas = await db.contaReceber.findMany({ where: { origemTipo: 'VENDA', origemId: vendaId }, select: { id: true, valorRecebido: true } });
  if (!contas.length) return false;
  const movs = await db.movimentoFinanceiro.findMany({ where: { contaReceberId: { in: contas.map((c) => c.id) } }, select: { valor: true, observacoes: true } });
  if (movs.some((m) => m.observacoes !== OBS_PAGO_NA_HORA)) return false;
  // valor recebido sem movimento (importado) também conta como baixa manual
  const automatico = movs.reduce((s, m) => s + m.valor, 0);
  const recebido = contas.reduce((s, c) => s + c.valorRecebido, 0);
  if (Math.abs(recebido - automatico) > 0.01) return false;
  const comissaoPaga = await db.comissao.count({ where: { origemTipo: 'VENDA', vendaId, status: 'PAGA' } });
  return comissaoPaga === 0;
}

export async function acaoReservarEstoque(ctx: ContextoAcao) {
  const { tx, entidadeId: id } = ctx;
  const venda = await tx.venda.findUnique({ where: { id }, include: { itens: { include: { produto: true } } } });
  if (!venda) throw new NotFound('Venda');
  if (venda.estoqueLancado) return; // já baixado: nada a reservar
  const depositoId = venda.depositoId || (await depositoPadraoId(tx));
  const itens = venda.itens
    .filter((it) => it.produtoId && movimentaEstoque(it.produto))
    .map((it) => ({ produtoId: it.produtoId!, depositoId, quantidade: it.quantidade }));
  await reservarItens(tx, 'VENDA', id, itens, `Reserva venda nº ${venda.numero}`, ctx.usuarioId);
}

export async function acaoLiberarReserva(ctx: ContextoAcao) {
  const venda = await ctx.tx.venda.findUnique({ where: { id: ctx.entidadeId }, select: { numero: true } });
  if (!venda) throw new NotFound('Venda');
  await liberarReservas(ctx.tx, 'VENDA', ctx.entidadeId, `Liberação reserva venda nº ${venda.numero}`, ctx.usuarioId);
}

/** gerarNfe como ação automática: ignora se já existe nota não cancelada. */
export async function acaoGerarNfe(ctx: ContextoAcao) {
  const venda = await ctx.tx.venda.findUnique({ where: { id: ctx.entidadeId }, include: { nota: true } });
  if (!venda) throw new NotFound('Venda');
  if (venda.nota && !['CANCELADA', 'INUTILIZADA', 'DENEGADA'].includes(venda.nota.situacao)) return;
  await gerarNfeDaVenda(ctx.tx, ctx.entidadeId, 55, null);
}

/** Cria a NotaFiscal PENDENTE da venda e vincula venda.notaId. Lança 422 se já houver nota não cancelada. */
export async function gerarNfeDaVenda(tx: Db, vendaId: number, modelo: 55 | 65, informacoesComplementares: string | null | undefined) {
  const venda = await tx.venda.findUnique({
    where: { id: vendaId },
    include: { nota: true, itens: { include: { produto: { select: { tipo: true } } } }, parcelas: { orderBy: { numero: 'asc' }, include: { formaPagamento: true } } },
  });
  if (!venda) throw new NotFound('Venda');
  // checklist completo: se falta algo, devolve TODAS as pendências com o link de onde corrigir
  const checagem = await verificarNfeDaVenda(tx, vendaId, modelo);
  if (!checagem.podeEmitir) throw new AppError(mensagemPendencias(checagem), 422, 'NFE_PENDENCIAS', checagem);
  const itensProduto = venda.itens.filter((i) => i.produtoId && i.produto?.tipo === 'P');
  if (!itensProduto.length) throw new AppError('A venda não possui itens de produto para emitir NF-e.', 422, 'SEM_ITENS');
  const descontoGeral = venda.descontoTipo === 'PERCENTUAL' ? arredondar(venda.totalProdutos * (venda.descontoValor / 100)) : venda.descontoValor;
  const nota = await criarNotaPendente(tx, {
    modelo,
    contatoId: venda.contatoId,
    itens: itensProduto.map((i) => ({
      produtoId: i.produtoId,
      codigo: i.codigo,
      descricao: i.descricao,
      unidade: i.unidade,
      quantidade: i.quantidade,
      valorUnitario: i.valorUnitario,
      desconto: i.desconto,
      total: i.total,
    })),
    valorFrete: venda.frete,
    valorOutras: venda.outrasDespesas,
    descontoGeral,
    formaPagamentoFiscal: venda.parcelas[0]?.formaPagamento?.codigoFiscal || '99',
    fretePorConta: venda.fretePorConta,
    informacoesComplementares: [informacoesComplementares, `Pedido de venda nº ${venda.numero}`].filter(Boolean).join(' | '),
  });
  await tx.venda.update({ where: { id: vendaId }, data: { notaId: nota.id } });
  return nota;
}

/** Checklist da NF da venda (o que falta e onde corrigir). */
export async function verificarNfeDaVenda(db: Db, vendaId: number, modelo: 55 | 65) {
  const venda = await db.venda.findUnique({ where: { id: vendaId }, include: { nota: { select: { id: true, numero: true, situacao: true } }, itens: { orderBy: { ordem: 'asc' } } } });
  if (!venda) throw new NotFound('Venda');
  if (venda.tipo === 'ORCAMENTO') throw new AppError('Orçamento não emite nota fiscal. Converta em venda primeiro.', 422, 'ORCAMENTO');
  return verificarNfe(db, {
    modelo,
    contatoId: venda.contatoId,
    itens: venda.itens.map((i) => ({ produtoId: i.produtoId, descricao: i.descricao, itemId: i.id })),
    origem: { tipo: 'VENDA', id: venda.id, numero: venda.numero, notaExistente: venda.nota },
  });
}

/** A venda tem reserva de estoque ativa? */
export async function temReserva(id: number, db: Db = prisma) {
  return (await reservasAtivas(db, 'VENDA', id)).length > 0;
}

// ---------------------------------------------------------------- criação (tela e integrações)
/**
 * Cria a venda/orçamento a partir de um body validado e roda as ações da situação inicial.
 * Usada pela tela (POST /vendas) e pela porta do PDV do site (modules/site).
 */
export async function criarVenda(body: VendaInput, usuarioId: number | null, observacaoHistorico?: string) {
  const contatoId = body.contatoId || (await consumidorFinalId());
  body.contatoId = contatoId;
  const modulo = moduloDe(body.tipo);
  const venda = await prisma.$transaction(async (tx) => {
    const { itens, totais, parcelas, data, garantia } = await prepararVenda(tx, body);
    const situacao = body.situacaoId
      ? await tx.situacao.findFirst({ where: { id: body.situacaoId, modulo, ativo: true } })
      : await situacaoInicial(modulo, tx);
    if (!situacao) throw new AppError(`Situação inválida para ${body.tipo === 'ORCAMENTO' ? 'orçamentos' : 'vendas'}.`, 422, 'SITUACAO');
    const numero = await proximoNumero(sequenciaDe(body.tipo), tx);
    // orçamento sem validade informada: 7 dias a partir da data
    let validade = body.validade ?? null;
    if (body.tipo === 'ORCAMENTO' && !validade) {
      validade = new Date(data);
      validade.setDate(validade.getDate() + 7);
    }
    const v = await tx.venda.create({
      data: {
        tipo: body.tipo,
        numero,
        data,
        validade: body.tipo === 'ORCAMENTO' ? validade : null,
        dataPrevista: body.dataPrevista,
        dataSaida: body.dataSaida,
        contatoId,
        vendedorId: body.vendedorId ?? null,
        anuncioId: body.anuncioId ?? null,
        situacaoId: situacao.id,
        depositoId: body.depositoId ?? null,
        categoriaFinanceiraId: body.categoriaFinanceiraId ?? null,
        origem: body.origem,
        numeroPedidoLoja: body.numeroPedidoLoja ?? null,
        totalProdutos: totais.totalProdutos,
        descontoTipo: body.descontoTipo,
        descontoValor: body.descontoValor,
        frete: body.frete,
        outrasDespesas: body.outrasDespesas,
        total: totais.total,
        custoTotal: totais.custoTotal,
        custoLogistica: body.custoLogistica,
        garantiaValor: garantia?.valor ?? null,
        garantiaUnidade: garantia?.unidade ?? null,
        observacoes: body.observacoes ?? null,
        observacoesInternas: body.observacoesInternas ?? null,
        transportadoraId: body.transportadoraId ?? null,
        fretePorConta: body.fretePorConta,
        quantidadeVolumes: body.quantidadeVolumes,
        pesoBruto: body.pesoBruto,
        itens: { create: itens },
        parcelas: { create: parcelas },
      },
    });
    await tx.historicoSituacao.create({
      data: { entidadeTipo: modulo, entidadeId: v.id, paraSituacaoId: situacao.id, paraSituacao: situacao.nome, usuarioId, observacao: observacaoHistorico ?? (body.tipo === 'ORCAMENTO' ? 'Orçamento criado' : 'Venda criada') },
    });
    return v;
  }, TRANSACAO_VENDA);

  // ações da situação inicial escolhida (ex.: criar já "Em aberto" reserva estoque) — orçamento não tem ações
  if (body.tipo === 'PEDIDO') {
    const sit = await prisma.situacao.findUnique({ where: { id: venda.situacaoId } });
    const acoesIniciais = sit ? (JSON.parse(sit.acoes || '[]') as Acao[]).filter((a) => a !== 'notificarCliente') : [];
    if (acoesIniciais.length) await executarAcoes('VENDA', venda.id, acoesIniciais, usuarioId);
    eventos.emitir('venda.criada', { vendaId: venda.id, usuarioId });
  }
  eventos.emitir('venda.alterada', { vendaId: venda.id, data: venda.data, tipo: venda.tipo });

  return venda;
}

// ---------------------------------------------------------------- finalização (regra do Balão, 28/10/2026)
/**
 * Uma venda só pode ser FINALIZADA (ir para uma situação final: "Fechada" ou "NF emitida") com:
 *  - ao menos um produto, todos com custo;
 *  - forma de pagamento em todas as parcelas;
 *  - vendedor responsável.
 * Cliente é opcional: sem cliente, a venda usa "Consumidor final". CPF/CNPJ, telefone, e-mail e
 * endereço NÃO bloqueiam o fechamento — a nota (NF-e/NFC-e) é que cobra isso, na hora de emitir.
 * Pode ser finalizada a partir de qualquer situação (inclusive Cancelada).
 */
export interface PendenciaFinalizacao {
  campo: string;
  mensagem: string;
  /** onde corrigir: 'venda' (editar a venda) ou 'cliente' (editar o cadastro do cliente) */
  onde: 'venda' | 'cliente';
}

const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** "Consumidor final" é o cliente genérico do balcão (sem documento). */
export function ehConsumidorFinal(c: { nome?: string | null; documento?: string | null } | null | undefined) {
  if (!c?.nome) return false;
  const n = semAcento(c.nome);
  return (n === 'consumidor final' || n === 'cliente final') && !(c.documento || '').replace(/\D/g, '');
}

/** Contato "Consumidor Final" (cria se não existir) — usado pelo botão da tela de venda. */
export async function consumidorFinalId(db: Db = prisma): Promise<number> {
  const achado = await db.contato.findFirst({
    where: { nome: { in: ['Consumidor Final', 'Consumidor final', 'CONSUMIDOR FINAL'] }, OR: [{ documento: null }, { documento: '' }] },
    orderBy: { id: 'asc' },
  });
  if (achado) {
    if (!achado.ativo) await db.contato.update({ where: { id: achado.id }, data: { ativo: true } });
    return achado.id;
  }
  return (await db.contato.create({ data: { nome: 'Consumidor Final', tipoPessoa: 'F', tipo: 'CLIENTE' } })).id;
}

type VendaParaFinalizar = {
  tipo: string;
  vendedorId: number | null;
  contato: { nome: string; documento: string | null; telefone: string | null; celular: string | null; email: string | null; logradouro: string | null; numero: string | null; bairro: string | null; municipio: string | null; uf: string | null; cep: string | null } | null;
  itens: { descricao: string; produtoId: number | null; custoUnitario: number; quantidade: number }[];
  parcelas: { formaPagamentoId: number | null }[];
};

export function pendenciasFinalizacao(v: VendaParaFinalizar): PendenciaFinalizacao[] {
  const p: PendenciaFinalizacao[] = [];
  if (v.tipo === 'ORCAMENTO') return [{ campo: 'tipo', mensagem: 'Orçamento não é finalizado: converta em venda primeiro.', onde: 'venda' }];

  // Sem cliente a venda segue (o servidor grava "Consumidor final"). Nome vazio no cadastro é o único dado de cliente que ainda trava.
  if (v.contato && !(v.contato.nome || '').trim()) p.push({ campo: 'cliente.nome', mensagem: 'Cliente sem nome.', onde: 'cliente' });

  if (!v.itens.length) p.push({ campo: 'itens', mensagem: 'A venda não tem nenhum produto.', onde: 'venda' });
  // Item sem custo real não trava o fechamento: a saída de caixa fica como custo pendente
  // e só é lançada quando o custo entra (no item ou no cadastro do produto).

  if (!v.parcelas.length || v.parcelas.some((x) => !x.formaPagamentoId)) p.push({ campo: 'pagamento', mensagem: 'Informe a forma de pagamento.', onde: 'venda' });
  if (!v.vendedorId) p.push({ campo: 'vendedor', mensagem: 'Informe o vendedor responsável.', onde: 'venda' });
  return p;
}

export function mensagemFinalizacao(p: PendenciaFinalizacao[]) {
  return `Não dá para finalizar a venda ainda. Falta: ${p.map((x) => x.mensagem.replace(/\.$/, '')).join('; ')}.`;
}

/** Lança 422 VENDA_INCOMPLETA com a lista do que falta (a tela mostra com links para corrigir). */
export async function exigirVendaCompleta(id: number, db: Db = prisma) {
  const v = await carregarVenda(db, id);
  const pend = pendenciasFinalizacao(v as any);
  if (pend.length) throw new AppError(mensagemFinalizacao(pend), 422, 'VENDA_INCOMPLETA', { pendencias: pend, contatoId: v.contatoId, vendaId: id });
  return v;
}

/** Situação "Fechada" do módulo VENDA (a que o botão "Finalizar venda" usa). */
export async function situacaoFinalizar(db: Db = prisma) {
  const s =
    (await db.situacao.findFirst({ where: { modulo: 'VENDA', nome: 'Fechada', ativo: true } })) ||
    (await db.situacao.findFirst({ where: { modulo: 'VENDA', final: true, cancelamento: false, ativo: true, NOT: { acoes: { contains: 'gerarNfe' } } }, orderBy: { ordem: 'asc' } }));
  if (!s) throw new AppError('Não há situação "Fechada" cadastrada para vendas.', 500, 'SITUACAO');
  return s;
}

// ---------------------------------------------------------------- finalizar venda + registrar a compra

/** Compra já registrada (e não cancelada) para esta venda pelo botão Finalizar, se houver. */
export async function compraDaVenda(numeroVenda: number, db: Db = prisma) {
  return db.compra.findFirst({
    where: { observacoesInternas: { contains: marcaCompraDaVenda(numeroVenda) }, situacao: { cancelamento: false } },
    select: { id: true, numero: true, total: true },
  });
}

export interface CompraDesfeita {
  compraId: number;
  numero: number;
  /** false = a compra ficou como estava (motivo diz por quê) */
  desfeita: boolean;
  motivo?: string;
  /** dinheiro que voltou para cada banco (pagamento automático estornado) */
  devolvido: { contaFinanceiraId: number; valor: number }[];
}

/**
 * Venda cancelada ou excluída: desfaz a compra que o sistema registrou sozinho ao finalizar essa venda —
 * o pagamento automático volta para o banco, o contas a pagar é cancelado, a mercadoria sai do estoque e a
 * compra vai para "Cancelado" (ou é apagada, quando a venda foi excluída). Nada disso é feito, e a compra fica
 * como está, se ela foi paga à mão ou se a mercadoria dela já saiu em outra venda.
 */
export async function desfazerCompraDaVenda(tx: Tx, venda: { id: number; numero: number }, usuarioId: number | null, modo: 'cancelar' | 'excluir'): Promise<CompraDesfeita | null> {
  if (modo === 'excluir') await apagarComprasCanceladasDaVenda(tx, venda.numero);
  const compra = await tx.compra.findFirst({
    where: { observacoesInternas: { contains: marcaCompraDaVenda(venda.numero) }, situacao: { cancelamento: false } },
    include: { itens: true, situacao: true },
  });
  if (!compra) return null;
  const r: CompraDesfeita = { compraId: compra.id, numero: compra.numero, desfeita: false, devolvido: [] };
  // A compra deixou de cobrir o custo (ou foi mantida): o CMV da venda acompanha. Sem contas lançadas, não faz nada.
  const alinhar = async (resultado: CompraDesfeita) => {
    if (venda.id > 0) await sincronizarSaidasDaVenda(tx, venda.id);
    return resultado;
  };
  const manter = async (motivo: string) => {
    r.motivo = motivo;
    // fica registrado na compra por que ela não foi desfeita junto com a venda
    await tx.historicoSituacao.create({
      data: { entidadeTipo: 'COMPRA', entidadeId: compra.id, deSituacaoId: compra.situacaoId, deSituacao: compra.situacao.nome, paraSituacaoId: compra.situacaoId, paraSituacao: compra.situacao.nome, usuarioId, observacao: `Venda nº ${venda.numero} ${modo === 'excluir' ? 'excluída' : 'cancelada'}: esta compra foi mantida porque ${motivo}.` },
    });
    return alinhar(r);
  };
  // mercadoria desta compra já saiu em OUTRA venda: a compra é real, não se mexe
  // (pelas alocações de verdade: quando a venda é apagada, as alocações dela somem em cascata e o contador fica velho)
  const alocadaFora = await tx.alocacaoCompra.count({ where: { compraItem: { compraId: compra.id }, vendaItem: { vendaId: { not: venda.id } } } });
  if (alocadaFora > 0) return manter('a mercadoria dela já saiu em outra venda');
  for (const it of compra.itens) {
    const soma = await tx.alocacaoCompra.aggregate({ where: { compraItemId: it.id, vendaItem: { vendaId: { not: venda.id } } }, _sum: { quantidade: true } });
    const certo = arredondar(soma._sum.quantidade || 0, 4);
    if (Math.abs(certo - it.quantidadeVendida) > 0.0001) await tx.compraItem.update({ where: { id: it.id }, data: { quantidadeVendida: certo } });
  }

  const obsAuto = obsCompraPagaAoFinalizar(venda.numero);
  const contas = await tx.contaPagar.findMany({ where: { origemTipo: 'COMPRA', origemId: compra.id } });
  const movsPorConta = new Map<number, { id: number; contaFinanceiraId: number; valor: number; juros: number; desconto: number; transacaoId: number | null; observacoes: string | null }[]>();
  const movsDaCompra = contas.length
    ? await tx.movimentoFinanceiro.findMany({ where: { contaPagarId: { in: contas.map((c) => c.id) } } })
    : [];
  for (const m of movsDaCompra) {
    if (!m.contaPagarId) continue;
    const lista = movsPorConta.get(m.contaPagarId) ?? [];
    lista.push(m);
    movsPorConta.set(m.contaPagarId, lista);
  }
  for (const cp of contas) {
    const movs = movsPorConta.get(cp.id) ?? [];
    // pagamento feito à mão (ou importado): quem pagou decide — a compra fica
    const automaticos = movs.filter((m) => (m.observacoes || '') === obsAuto || (m.observacoes || '').startsWith(OBS_PAGO_COM_CREDITO));
    if (movs.length !== automaticos.length) return manter('o pagamento dela foi lançado à mão no contas a pagar');
    const somaAuto = arredondar(automaticos.reduce((s, m) => s + m.valor, 0));
    if (cp.valorPago > somaAuto + 0.009) return manter('ela tem pagamento lançado à mão no contas a pagar');
  }

  // 1. pagamento automático: dinheiro volta para o banco de onde saiu
  for (const cp of contas) {
    const movs = (movsPorConta.get(cp.id) || []).filter((m) => (m.observacoes || '') === obsAuto);
    if (!movs.length) continue;
    let pago = cp.valorPago;
    for (const m of movs) {
      await tx.contaFinanceira.update({ where: { id: m.contaFinanceiraId }, data: { saldoAtual: { increment: arredondar(m.valor) } } });
      if (m.transacaoId) await tx.transacaoBancaria.update({ where: { id: m.transacaoId }, data: { conciliado: false } });
      await tx.movimentoFinanceiro.delete({ where: { id: m.id } });
      pago = arredondar(pago - m.valor);
      r.devolvido.push({ contaFinanceiraId: m.contaFinanceiraId, valor: arredondar(m.valor) });
    }
    const zerada = pago < 0.01;
    await tx.contaPagar.update({
      where: { id: cp.id },
      data: {
        valorPago: zerada ? 0 : pago,
        juros: zerada ? 0 : cp.juros,
        desconto: zerada ? 0 : cp.desconto,
        situacao: zerada ? 'ABERTO' : 'PARCIAL',
        dataPagamento: zerada ? null : cp.dataPagamento,
        observacoes: (cp.observacoes || '').split('\n').filter((l) => l !== obsAuto).join('\n') || null,
      },
    });
  }
  // 2. contas a pagar canceladas (crédito bancário: cancela o empréstimo — bloqueia se o credor já foi pago) e mercadoria fora do estoque
  const ctx: ContextoAcao = { modulo: 'COMPRA', entidadeId: compra.id, tx, usuarioId, situacaoOrigemId: compra.situacaoId, situacaoDestinoId: compra.situacaoId };
  try {
    await compraEstornarContas(ctx);
  } catch (e) {
    if (e instanceof AppError) return manter(e.message.replace(/\.$/, ''));
    throw e;
  }
  await compraEstornarEstoque(ctx);
  r.desfeita = true;

  if (modo === 'excluir' && (await apagarCompra(tx, compra.id))) return alinhar(r); // a venda deixou de existir: a compra que nasceu dela some junto
  const cancelado = await tx.situacao.findFirst({ where: { modulo: 'COMPRA', cancelamento: true, ativo: true }, orderBy: { ordem: 'asc' } });
  if (cancelado) {
    await tx.compra.update({ where: { id: compra.id }, data: { situacaoId: cancelado.id } });
    await tx.historicoSituacao.create({
      data: { entidadeTipo: 'COMPRA', entidadeId: compra.id, deSituacaoId: compra.situacaoId, deSituacao: compra.situacao.nome, paraSituacaoId: cancelado.id, paraSituacao: cancelado.nome, usuarioId, observacao: `Automático: venda nº ${venda.numero} cancelada` },
    });
  }
  return alinhar(r);
}

/** Apaga uma compra já sem estoque/contas lançados (contas canceladas sem pagamento e histórico junto). Não apaga se tem empréstimo ligado. */
async function apagarCompra(tx: Tx, compraId: number) {
  const c = await tx.compra.findUnique({ where: { id: compraId }, include: { _count: { select: { emprestimos: true } } } });
  if (!c || c.estoqueLancado || c.contasLancadas || c._count.emprestimos > 0) return false;
  if (await tx.alocacaoCompra.count({ where: { compraItem: { compraId } } })) return false;
  if (await tx.contaPagar.count({ where: { origemTipo: 'COMPRA', origemId: compraId, OR: [{ valorPago: { gt: 0 } }, { situacao: { not: 'CANCELADO' } }] } })) return false;
  await tx.contaPagar.deleteMany({ where: { origemTipo: 'COMPRA', origemId: compraId, situacao: 'CANCELADO', valorPago: 0 } });
  await tx.historicoSituacao.deleteMany({ where: { entidadeTipo: 'COMPRA', entidadeId: compraId } });
  await tx.compra.delete({ where: { id: compraId } });
  return true;
}

/** Venda excluída: as compras registradas ao finalizá-la que já estavam canceladas (sem nada pago) também somem. */
async function apagarComprasCanceladasDaVenda(tx: Tx, numeroVenda: number) {
  const canceladas = await tx.compra.findMany({ where: { observacoesInternas: { contains: marcaCompraDaVenda(numeroVenda) }, situacao: { cancelamento: true } }, select: { id: true } });
  for (const c of canceladas) await apagarCompra(tx, c.id);
}

/** Hook do motor: ao cancelar a venda, desfaz a compra registrada ao finalizar (se houver). */
export async function aoCancelarVenda(ctx: ContextoAcao) {
  const venda = await ctx.tx.venda.findUnique({ where: { id: ctx.entidadeId }, select: { id: true, numero: true, tipo: true } });
  if (!venda || venda.tipo !== 'PEDIDO') return;
  const r = await desfazerCompraDaVenda(ctx.tx, venda, ctx.usuarioId, 'cancelar');
  if (r && ctx.extras) ctx.extras.compra = r;
}

/** Contato "Fornecedor não informado" (cria se não existir) — quando a compra é registrada sem escolher fornecedor. */
async function fornecedorNaoInformadoId(db: Db): Promise<number> {
  const achado = await db.contato.findFirst({ where: { nome: 'Fornecedor não informado' }, orderBy: { id: 'asc' } });
  if (achado) return achado.id;
  return (await db.contato.create({ data: { nome: 'Fornecedor não informado', tipoPessoa: 'J', tipo: 'FORNECEDOR' } })).id;
}

/** Conta que paga as compras quando não é escolhida: a padrão (banco primeiro), senão a primeira ativa. */
async function contaPagamentoPadraoId(db: Db): Promise<number> {
  const c =
    (await db.contaFinanceira.findFirst({ where: { ativo: true, padrao: true }, orderBy: [{ tipo: 'asc' }, { id: 'asc' }], select: { id: true } })) ||
    (await db.contaFinanceira.findFirst({ where: { ativo: true }, orderBy: { id: 'asc' }, select: { id: true } }));
  if (!c) throw new AppError('Cadastre uma conta bancária/caixa para lançar o pagamento da compra.', 422, 'SEM_CONTA_FINANCEIRA');
  return c.id;
}

export interface CompraDaVendaInput {
  fornecedorId?: number | null;
  /** a compra já foi paga → baixa no contas a pagar hoje */
  paga: boolean;
  contaFinanceiraId?: number | null;
  /** vencimento quando ainda não foi paga (padrão: hoje) */
  vencimento?: Date | null;
  /** paga com a forma "Crédito bancário": o credor paga o fornecedor e a devolução + taxa vai para o contas a pagar */
  creditoBancario?: boolean | null;
}

/**
 * Registra o pedido de compra da mercadoria vendida, com o custo informado na venda:
 * situação "Fechado" (entra no estoque e gera o contas a pagar), ligada aos itens da venda
 * (a compra vira "Vendido") e, se já paga, com o pagamento baixado na conta escolhida.
 */
export async function registrarCompraDaVenda(vendaId: number, p: CompraDaVendaInput, usuarioId: number | null) {
  const venda = await prisma.venda.findUnique({ where: { id: vendaId }, include: { itens: { include: { produto: true }, orderBy: { ordem: 'asc' } } } });
  if (!venda) throw new NotFound('Venda');
  const existente = await compraDaVenda(venda.numero);
  if (existente) return { compra: existente, jaExistia: true, paga: false };
  // consignado já tem a compra dele (e o pagamento ao consignante sai pela consignação)
  const consignados = new Set((await prisma.consignacao.findMany({ where: { produtoId: { in: venda.itens.map((i) => i.produtoId).filter((x): x is number => !!x) } }, select: { produtoId: true } })).map((c) => c.produtoId));
  const itens = venda.itens.filter((i) => i.custoUnitario > 0 && !(i.produtoId && consignados.has(i.produtoId)));
  if (!itens.length && consignados.size) return { compra: null, jaExistia: false, paga: false, consignado: true };
  if (!itens.length) throw new AppError('Os produtos da venda estão sem custo: informe o custo para registrar a compra.', 422, 'SEM_CUSTO');
  const fechado =
    (await prisma.situacao.findFirst({ where: { modulo: 'COMPRA', nome: 'Fechado', ativo: true } })) ||
    (await prisma.situacao.findFirst({ where: { modulo: 'COMPRA', final: true, cancelamento: false, ativo: true }, orderBy: { ordem: 'asc' } }));
  if (!fechado) throw new AppError('Não há situação "Fechado" cadastrada para compras.', 500, 'SITUACAO');
  if (p.fornecedorId && !(await prisma.contato.findUnique({ where: { id: p.fornecedorId }, select: { id: true } }))) throw new AppError('Fornecedor não encontrado.', 422, 'FORNECEDOR');
  const fornecedorId = p.fornecedorId || (await fornecedorNaoInformadoId(prisma));
  const hoje = hojeMeioDia();
  const formaCredito = p.creditoBancario ? await formaCreditoBancario() : null;
  if (p.creditoBancario && !formaCredito) throw new AppError('Cadastre a forma de pagamento "Crédito bancário" para pagar a compra com o crédito.', 422, 'FORMA_PAGAMENTO', { link: '/configuracoes/formas-pagamento' });
  if (formaCredito) p = { ...p, paga: false };
  const vencimento = p.paga || formaCredito ? hoje : p.vencimento || hoje;
  const marca = marcaCompraDaVenda(venda.numero);

  const compra = await prisma.$transaction(async (tx) => {
    const fornecedor = await tx.contato.findUnique({ where: { id: fornecedorId }, select: { id: true, tipo: true } });
    if (fornecedor) await promoverPapel(tx, fornecedor, 'FORNECEDOR');
    const numero = await proximoNumero('COMPRA', tx);
    const linhas = itens.map((i, idx) => ({ produtoId: i.produtoId, descricao: i.descricao, unidade: i.unidade, quantidade: i.quantidade, valorUnitario: i.custoUnitario, total: arredondar(i.custoUnitario * i.quantidade), ordem: idx }));
    const total = arredondar(linhas.reduce((s, l) => s + l.total, 0));
    const c = await tx.compra.create({
      data: {
        numero,
        data: hoje,
        fornecedorId,
        situacaoId: fechado.id,
        depositoId: venda.depositoId ?? null,
        totalProdutos: total,
        total,
        observacoesInternas: marca,
        itens: { create: linhas },
        parcelas: { create: [{ numero: 1, dataVencimento: vencimento, valor: total, formaPagamentoId: formaCredito?.id ?? null }] },
      },
    });
    await tx.historicoSituacao.create({ data: { entidadeTipo: 'COMPRA', entidadeId: c.id, paraSituacaoId: fechado.id, paraSituacao: fechado.nome, usuarioId, observacao: marca } });
    const ctx: ContextoAcao = { modulo: 'COMPRA', entidadeId: c.id, tx, usuarioId, situacaoOrigemId: null, situacaoDestinoId: fechado.id };
    const acoes = JSON.parse(fechado.acoes || '[]') as string[];
    if (acoes.includes('lancarEstoque')) await compraLancarEstoque(ctx);
    await compraLancarContas(ctx); // sempre: é o que registra o pagamento

    // liga a mercadoria desta compra à venda (compra vira "Vendido")
    if (acoes.includes('lancarEstoque')) {
      const cItens = await tx.compraItem.findMany({ where: { compraId: c.id }, orderBy: { ordem: 'asc' } });
      for (let k = 0; k < itens.length; k++) {
        const vi = itens[k];
        const ci = cItens[k];
        if (!ci || !vi.produtoId || !movimentaEstoque(vi.produto)) continue;
        const ja = await tx.alocacaoCompra.aggregate({ where: { vendaItemId: vi.id }, _sum: { quantidade: true } });
        const q = arredondar(Math.min(ci.quantidade, vi.quantidade - (ja._sum.quantidade || 0)), 4);
        if (q <= 0) continue;
        await tx.alocacaoCompra.create({ data: { vendaItemId: vi.id, compraItemId: ci.id, quantidade: q } });
        await tx.compraItem.update({ where: { id: ci.id }, data: { quantidadeVendida: { increment: q } } });
      }
      await marcarCompraVendida(tx, c.id, venda.numero, usuarioId);
    }

    if (p.paga) {
      const contaId = p.contaFinanceiraId || (await contaPagamentoPadraoId(tx));
      const cps = await tx.contaPagar.findMany({ where: { origemTipo: 'COMPRA', origemId: c.id, situacao: { in: ['ABERTO', 'PARCIAL'] } } });
      for (const cp of cps) {
        const saldo = saldoContaPagar(cp);
        if (saldo >= 0.01) await baixarContaPagar({ id: cp.id, valor: saldo, data: hoje, contaFinanceiraId: contaId, observacoes: obsCompraPagaAoFinalizar(venda.numero) }, tx);
      }
    }
    // Se o CMV saiu antes da compra (venda já fechada, ou pago na hora ao salvar), cancela essa saída agora.
    await sincronizarSaidasDaVenda(tx, vendaId);
    return { id: c.id, numero: c.numero, total };
  }, TRANSACAO_VENDA);
  eventos.emitir('compra.criada', { compraId: compra.id, usuarioId });
  return { compra, jaExistia: false, paga: p.paga };
}

// ---------------------------------------------------------------- finalizar venda: recebimento em cada banco
export interface RecebimentoFinalizacao {
  parcelaId: number;
  /** forma de pagamento escolhida no fechamento (pode trocar a do pedido) */
  formaPagamentoId?: number | null;
  /** o dinheiro desta parcela já entrou? (false = fica em aberto no contas a receber) */
  recebido: boolean;
  /** banco/conta onde o dinheiro entrou */
  contaFinanceiraId?: number | null;
  /** forma "Crédito bancário": quem paga o credor */
  creditoPagador?: 'CLIENTE' | 'LOJA' | null;
}

/** Parcelas da venda com a conta sugerida (banco da forma de pagamento) e onde já foi recebida, para a tela de finalizar. */
export async function parcelasParaFinalizar(vendaId: number, db: Db = prisma) {
  const contaPadrao = await contaRecebimentoVendaId(db);
  const parcelas = await db.vendaParcela.findMany({
    where: { vendaId },
    orderBy: { numero: 'asc' },
    include: { formaPagamento: { select: { id: true, nome: true, tipo: true, contaFinanceiraId: true } }, contaReceber: { select: { id: true, situacao: true, contaFinanceiraId: true, valorRecebido: true } } },
  });
  return parcelas.map((p) => {
    const recebida = !!p.contaReceber && p.contaReceber.situacao === 'RECEBIDO';
    const pagoNaHora = !!p.formaPagamento && TIPOS_PAGO_NA_HORA.includes(p.formaPagamento.tipo);
    return {
      id: p.id,
      numero: p.numero,
      valor: p.valor,
      dataVencimento: p.dataVencimento,
      formaPagamento: p.formaPagamento ? { id: p.formaPagamento.id, nome: p.formaPagamento.nome, tipo: p.formaPagamento.tipo } : null,
      recebida,
      contaAtualId: recebida ? p.contaReceber!.contaFinanceiraId : null,
      contaSugeridaId: (recebida ? p.contaReceber!.contaFinanceiraId : null) || p.formaPagamento?.contaFinanceiraId || contaPadrao,
      /** forma "Crédito bancário": quem paga o credor */
      creditoPagador: p.creditoPagador ?? 'CLIENTE',
      /** o que a tela já deixa marcado: pago na hora (dinheiro/PIX/cartão/transferência) = recebido */
      recebidoSugerido: recebida || pagoNaHora,
    };
  });
}

/**
 * Depois de finalizar: deixa cada parcela recebida no banco escolhido (ou em aberto).
 * Recebimento automático em outro banco é refeito no banco certo; baixa manual não é tocada.
 */
export async function aplicarRecebimentosFinalizacao(vendaId: number, lista: RecebimentoFinalizacao[]) {
  if (!lista.length) return 0;
  return prisma.$transaction(async (tx) => {
    const venda = await tx.venda.findUnique({ where: { id: vendaId }, select: { data: true } });
    if (!venda) throw new NotFound('Venda');
    const parcelas = await tx.vendaParcela.findMany({ where: { vendaId, id: { in: lista.map((r) => r.parcelaId) } }, select: { contaReceberId: true } });
    const crIds = parcelas.map((p) => p.contaReceberId).filter((x): x is number => !!x);
    const todosMovs = crIds.length ? await tx.movimentoFinanceiro.findMany({ where: { contaReceberId: { in: crIds } } }) : [];
    const movsPorCr = new Map<number, typeof todosMovs>();
    for (const m of todosMovs) {
      if (!m.contaReceberId) continue;
      const arr = movsPorCr.get(m.contaReceberId) ?? [];
      arr.push(m);
      movsPorCr.set(m.contaReceberId, arr);
    }
    let alterados = 0;
    for (const r of lista) {
      const p = await tx.vendaParcela.findFirst({ where: { id: r.parcelaId, vendaId }, include: { contaReceber: true } });
      if (!p) continue;
      // forma de pagamento escolhida no fechamento
      if (r.formaPagamentoId && r.formaPagamentoId !== p.formaPagamentoId) {
        const forma = await tx.formaPagamento.findUnique({ where: { id: r.formaPagamentoId } });
        if (!forma) throw new AppError(`Parcela ${p.numero}: forma de pagamento não encontrada.`, 422, 'FORMA_PAGAMENTO');
        await tx.vendaParcela.update({ where: { id: p.id }, data: { formaPagamentoId: forma.id } });
        if (p.contaReceberId) await tx.contaReceber.update({ where: { id: p.contaReceberId }, data: { formaPagamentoId: forma.id } });
        p.formaPagamentoId = forma.id;
      }
      // banco tem de ser um dos que recebem esta forma (quando a forma tem a lista)
      if (r.recebido && r.contaFinanceiraId && p.formaPagamentoId) {
        const forma = await tx.formaPagamento.findUnique({ where: { id: p.formaPagamentoId }, select: { nome: true, contasPermitidas: true } });
        const permitidas = lerContasPermitidas(forma?.contasPermitidas);
        if (permitidas.length && !permitidas.includes(r.contaFinanceiraId)) throw new AppError(`Parcela ${p.numero}: ${forma?.nome} não entra nesse banco.`, 422, 'BANCO_NAO_PERMITIDO');
      }
      const cr = p.contaReceber ? await tx.contaReceber.findUnique({ where: { id: p.contaReceber.id } }) : null;
      if (!cr || cr.situacao === 'CANCELADO') continue;
      const movs = movsPorCr.get(cr.id) ?? [];
      const soAutomatico = movs.every((m) => m.observacoes === OBS_PAGO_NA_HORA);
      if (!soAutomatico) continue; // recebimento lançado à mão: respeita
      // crédito bancário: o dinheiro vem do credor (empréstimo); o boleto do cliente fica em aberto
      const formaAtual = p.formaPagamentoId ? await tx.formaPagamento.findUnique({ where: { id: p.formaPagamentoId }, select: { tipo: true } }) : null;
      if (formaAtual?.tipo === TIPO_CARNE) {
        // carnê: o cliente paga cada parcela depois, por PIX; nada de "já recebido"
        for (const m of movs) {
          await tx.contaFinanceira.update({ where: { id: m.contaFinanceiraId }, data: { saldoAtual: { decrement: arredondar(m.valor) } } });
          await tx.movimentoFinanceiro.delete({ where: { id: m.id } });
        }
        if (movs.length) await tx.contaReceber.update({ where: { id: cr.id }, data: { valorRecebido: 0, juros: 0, desconto: 0, situacao: 'ABERTO', dataRecebimento: null } });
        alterados++;
        continue;
      }
      if (formaAtual?.tipo === TIPO_CREDITO_BANCARIO) {
        await tx.vendaParcela.update({ where: { id: p.id }, data: { creditoPagador: r.creditoPagador ?? p.creditoPagador ?? 'CLIENTE' } });
        for (const m of movs) {
          await tx.contaFinanceira.update({ where: { id: m.contaFinanceiraId }, data: { saldoAtual: { decrement: arredondar(m.valor) } } });
          await tx.movimentoFinanceiro.delete({ where: { id: m.id } });
        }
        if (movs.length) await tx.contaReceber.update({ where: { id: cr.id }, data: { valorRecebido: 0, juros: 0, desconto: 0, situacao: 'ABERTO', dataRecebimento: null } });
        alterados++;
        continue;
      }
      const contaId = r.contaFinanceiraId || null;
      const jaCerto = r.recebido ? cr.situacao === 'RECEBIDO' && movs.length > 0 && movs.every((m) => m.contaFinanceiraId === contaId) : movs.length === 0;
      if (jaCerto) continue;
      // desfaz o automático desta parcela
      for (const m of movs) {
        await tx.contaFinanceira.update({ where: { id: m.contaFinanceiraId }, data: { saldoAtual: { decrement: arredondar(m.valor) } } });
        await tx.movimentoFinanceiro.delete({ where: { id: m.id } });
      }
      const limpa = await tx.contaReceber.update({
        where: { id: cr.id },
        data: { valorRecebido: 0, juros: 0, desconto: 0, situacao: 'ABERTO', dataRecebimento: null, observacoes: (cr.observacoes || '').split('\n').filter((l) => l !== OBS_PAGO_NA_HORA).join('\n') || null },
      });
      if (r.recebido) {
        if (!contaId) throw new AppError(`Parcela ${p.numero}: escolha o banco onde o dinheiro entrou.`, 422, 'SEM_CONTA_FINANCEIRA');
        await baixarComTaxa(tx, { contaReceberId: limpa.id, saldo: saldoContaReceber(limpa), data: venda.data, contaFinanceiraId: contaId, formaPagamentoId: p.formaPagamentoId });
      }
      alterados++;
    }
    // parcelas que ficaram com "Crédito bancário" viram empréstimo (ou mudam de quem paga)
    await lancarCreditoBancarioVenda(tx, vendaId);
    await lancarCarneVenda(tx, vendaId);
    await sincronizarSaidasDaVenda(tx, vendaId);
    return alterados;
  }, TRANSACAO_VENDA);
}

/** Formas de pagamento ativas com os bancos que recebem cada uma (tela de finalizar: forma → banco). */
export async function formasParaFinalizar(db: Db = prisma) {
  const formas = await db.formaPagamento.findMany({ where: { ativo: true }, orderBy: { nome: 'asc' }, select: { id: true, nome: true, tipo: true, contaFinanceiraId: true, contasPermitidas: true } });
  return formas.map((f) => ({ ...f, contasPermitidas: lerContasPermitidas(f.contasPermitidas) }));
}

/** Confere as escolhas do fechamento ANTES de lançar qualquer coisa (forma existe, banco escolhido e permitido). */
export async function validarRecebimentosFinalizacao(vendaId: number, lista: RecebimentoFinalizacao[], db: Db = prisma) {
  const parcelas = await db.vendaParcela.findMany({ where: { vendaId }, select: { id: true, numero: true, formaPagamentoId: true } });
  for (const r of lista) {
    const p = parcelas.find((x) => x.id === r.parcelaId);
    if (!p) throw new AppError('Parcela não pertence a esta venda.', 422, 'PARCELA');
    const formaId = r.formaPagamentoId || p.formaPagamentoId;
    const forma = formaId ? await db.formaPagamento.findUnique({ where: { id: formaId }, select: { nome: true, tipo: true, contasPermitidas: true, ativo: true } }) : null;
    if (!forma) throw new AppError(`Parcela ${p.numero}: escolha a forma de pagamento.`, 422, 'FORMA_PAGAMENTO');
    // crédito bancário: o banco é o da forma (o dinheiro vem do credor), não há "já recebido"
    if (!r.recebido || forma.tipo === TIPO_CREDITO_BANCARIO || forma.tipo === TIPO_CARNE) continue;
    if (!r.contaFinanceiraId) throw new AppError(`Parcela ${p.numero}: escolha onde o dinheiro entrou.`, 422, 'SEM_CONTA_FINANCEIRA');
    const conta = await db.contaFinanceira.findFirst({ where: { id: r.contaFinanceiraId, ativo: true }, select: { id: true } });
    if (!conta) throw new AppError(`Parcela ${p.numero}: banco não encontrado.`, 422, 'SEM_CONTA_FINANCEIRA');
    const permitidas = lerContasPermitidas(forma.contasPermitidas);
    if (permitidas.length && !permitidas.includes(r.contaFinanceiraId)) throw new AppError(`Parcela ${p.numero}: ${forma.nome} não entra nesse banco.`, 422, 'BANCO_NAO_PERMITIDO');
  }
}
