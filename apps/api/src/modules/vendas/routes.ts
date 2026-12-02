/**
 * Vendas (pedidos) e orçamentos — módulo completo conforme docs/API.md.
 * Orçamento = Venda com tipo ORCAMENTO: numeração e situações próprias (módulo ORCAMENTO do motor),
 * nunca movimenta estoque/financeiro nem emite nota; "converter" gera a venda vinculada.
 */
import type { FastifyInstance } from 'fastify';
import { criarLinkPagamento } from '../../integracoes/mercadopago/link.js';
import { z } from 'zod';
import { previaCarneVenda } from '../carnes/service.js';
import { prisma } from '../../lib/prisma.js';
import { TRANSACAO_VENDA } from '../../lib/transacao-venda.js';
import { AppError, NotFound } from '../../lib/errors.js';
import { auditar } from '../../lib/auditoria.js';
import { arredondar, dataSchema, paginar, proximoNumero, respostaPaginada } from '../../lib/util.js';
import { eventos } from '../../core/eventos.js';
import { vendedorDoUsuario } from '../comum/vendedores.js';
import { vendedorRestrito, whereVendasDoUsuario } from '../comum/escopo-vendas.js';
import { executarAcoes, mudarSituacao, registrarAcao, registrarModulo, situacaoInicial, type Acao, registrarAoCancelar } from '../../core/situacoes.js';
import { idDe } from '../comum/zod.js';
import { intervalo, hojeMeioDia } from '../comum/datas.js';
import { enfileirarNotificacao, variaveisTemplate } from '../comum/notificar.js';
import { enviarNotificacao } from '../notificacoes/service.js';
import { atualizarCobrancaDaVenda, cancelarCobrancaDaVenda, cobrancaAutomatica, gerarCobrancaDaVenda } from '../../integracoes/asaas/cobranca.js';
import {
  acaoEstornarContas,
  acaoEstornarEstoque,
  acaoGerarNfe,
  acaoLancarContas,
  acaoLancarEstoque,
  acaoLiberarReserva,
  acaoReservarEstoque,
  aprovarOrcamento,
  carregarVenda,
  converterOrcamento,
  situacaoConverteOrcamento,
  vendaGeradaDoOrcamento,
  copiarVenda,
  criarVenda,
  exigirPedido,
  gerarNfeDaVenda,
  verificarNfeDaVenda,
  gerarParcelas,
  includeLista,
  moduloDe,
  prepararVenda,
  sequenciaDe,
  temReserva,
  transferirVendedor,
  receberVendaPagaNaHora,
  soRecebimentoAutomatico,
  vendaCompleta,
  consumidorFinalId,
  exigirVendaCompleta,
  mensagemFinalizacao,
  pendenciasFinalizacao,
  situacaoFinalizar,
  compraDaVenda,
  parcelasParaFinalizar,
  formasParaFinalizar,
  aplicarRecebimentosFinalizacao,
  validarRecebimentosFinalizacao,
  registrarCompraDaVenda,
  aoCancelarVenda,
  desfazerCompraDaVenda,
  type CompraDesfeita,
} from './service.js';
import { corrigirCmvDuplicadoDaCompra, resumoCaixaDaVenda, sincronizarSaidasDaVenda } from './saidas.js';
import { acoesBody, aprovarBody, CAMPOS_LIVRES, converterBody, gerarNfeBody, gerarParcelasBody, listaQuery, notificarBody, situacaoBody, transferirVendedorBody, vendaSchema } from './schemas.js';
import { responderHtml } from '../comum/html.js';
import { htmlVenda } from './imprimir.js';
import { gravarPdfVenda, nomeArquivoPdf, pdfVenda } from './pdf.js';

// ---------------------------------------------------------------- motor de situações
const adaptadorVenda = {
  obterSituacaoId: async (id: number, tx: any) => {
    const v = await tx.venda.findUnique({ where: { id }, select: { situacaoId: true } });
    if (!v) throw new NotFound('Venda');
    return v.situacaoId as number;
  },
  gravarSituacao: async (id: number, situacaoId: number, tx: any) => {
    await tx.venda.update({ where: { id }, data: { situacaoId } });
  },
};
registrarModulo('VENDA', adaptadorVenda);
// orçamento: mesma tabela, situações próprias e nenhuma ação de estoque/financeiro registrada
registrarModulo('ORCAMENTO', adaptadorVenda);
registrarAcao('VENDA', 'lancarEstoque', acaoLancarEstoque);
registrarAcao('VENDA', 'estornarEstoque', acaoEstornarEstoque);
registrarAcao('VENDA', 'lancarContas', acaoLancarContas);
registrarAcao('VENDA', 'estornarContas', acaoEstornarContas);
registrarAcao('VENDA', 'reservarEstoque', acaoReservarEstoque);
registrarAcao('VENDA', 'liberarReserva', acaoLiberarReserva);
registrarAcao('VENDA', 'gerarNfe', acaoGerarNfe);
// venda cancelada: a compra registrada ao finalizar (e o pagamento dela) é desfeita junto
registrarAoCancelar('VENDA', aoCancelarVenda);

// NF-e autorizada → venda vai para "NF emitida"; NF-e cancelada → volta para "Fechada" (quando essas situações existem)
async function moverVendaPorNota(notaId: number, destinoNome: 'NF emitida' | 'Fechada', observacao: string) {
  const venda = await prisma.venda.findFirst({ where: { notaId }, include: { situacao: true } });
  if (!venda) return;
  const destino = await prisma.situacao.findFirst({ where: { modulo: 'VENDA', nome: destinoNome, ativo: true } });
  if (!destino || venda.situacaoId === destino.id) return;
  if (destinoNome === 'NF emitida' && venda.situacao.cancelamento) return;
  if (destinoNome === 'Fechada' && venda.situacao.nome !== 'NF emitida') return;
  await mudarSituacao({ modulo: 'VENDA', entidadeId: venda.id, situacaoDestinoId: destino.id, usuarioId: null, observacao, forcar: true });
}
eventos.ouvir('nfe.autorizada', (d) => moverVendaPorNota(d.notaId, 'NF emitida', 'Automático: NF-e autorizada'));
eventos.ouvir('nfe.cancelada', (d) => moverVendaPorNota(d.notaId, 'Fechada', 'Automático: NF-e cancelada'));
// venda paga na hora (dinheiro/PIX/cartão/transferência) entra no caixa ao salvar — vale para tela, PDV, API e clonagem
eventos.ouvir('venda.alterada', async (d) => {
  if (d.tipo !== 'PEDIDO') return;
  await prisma.$transaction((tx) => receberVendaPagaNaHora(tx, d.vendaId), TRANSACAO_VENDA);
});

/**
 * Resumo do que a lista está mostrando (painel à direita do filtro): total vendido, nº de vendas,
 * ticket médio e vendedor destaque. Canceladas ficam de fora, a menos que a pessoa tenha escolhido
 * as situações no filtro (aí vale exatamente o que ela escolheu).
 * VENDEDOR vê o nome do destaque, mas o valor dele só se o destaque for ele mesmo (mesma regra do ranking).
 */
async function resumoLista(where: any, filtrouSituacao: boolean, usuario: { perfil?: string; vendedorId?: number | null }) {
  const w = { ...where };
  let canceladas = 0;
  if (!filtrouSituacao) {
    const sitCanc = (await prisma.situacao.findMany({ where: { modulo: { in: ['VENDA', 'ORCAMENTO'] }, cancelamento: true }, select: { id: true } })).map((x) => x.id);
    if (sitCanc.length) {
      w.situacaoId = { notIn: sitCanc };
      canceladas = await prisma.venda.count({ where: { ...where, situacaoId: { in: sitCanc } } });
    }
  }
  const grupos = await prisma.venda.groupBy({ by: ['vendedorId'], where: w, _sum: { total: true }, _count: { _all: true } });
  const valor = grupos.reduce((t, g) => t + (g._sum.total || 0), 0);
  const quantidade = grupos.reduce((t, g) => t + g._count._all, 0);
  const top = grupos.filter((g) => g.vendedorId).sort((a, b) => (b._sum.total || 0) - (a._sum.total || 0))[0];
  let destaque: { id: number; nome: string; valor: number | null; quantidade: number; participacaoPct: number | null } | null = null;
  if (top && (top._sum.total || 0) > 0) {
    const v = await prisma.vendedor.findUnique({ where: { id: top.vendedorId! }, select: { id: true, nome: true } });
    const podeVerValor = usuario.perfil !== 'VENDEDOR' || usuario.vendedorId === top.vendedorId;
    const vTop = top._sum.total || 0;
    destaque = v
      ? { id: v.id, nome: v.nome, valor: podeVerValor ? Math.round(vTop * 100) / 100 : null, quantidade: top._count._all, participacaoPct: podeVerValor && valor ? Math.round((vTop / valor) * 1000) / 10 : null }
      : null;
  }
  return {
    valor: Math.round(valor * 100) / 100,
    quantidade,
    ticketMedio: quantidade ? Math.round((valor / quantidade) * 100) / 100 : 0,
    canceladasForaDoTotal: canceladas,
    destaque,
  };
}

/** Ações da situação inicial da venda gerada (ex.: reservar estoque). Erro aqui não desfaz a venda. */
async function rodarAcoesIniciais(vendaId: number, acoesJson: string | null | undefined, usuarioId: number | null) {
  const acoes = (JSON.parse(acoesJson || '[]') as Acao[]).filter((a) => a !== 'notificarCliente');
  if (!acoes.length) return [] as Acao[];
  try {
    await executarAcoes('VENDA', vendaId, acoes, usuarioId);
    return acoes;
  } catch (e) {
    console.error('[converter] venda criada, mas a ação inicial falhou', e);
    return [] as Acao[];
  }
}

export default async function vendasRoutes(app: FastifyInstance) {
  /**
   * CMV que saiu junto com a compra paga ao finalizar. dryRun (padrão) só lista.
   * dryRun false estorna e cancela o CMV duplicado. Idempotente: a segunda chamada não acha mais nada.
   * Não rode o modo real na loja sem o OK do Thiago.
   */
  app.post('/api/v1/vendas/corrigir-cmv-duplicado', { preHandler: app.exigirPerfil('ADMIN') }, async (req) => {
    const body = z.object({ dryRun: z.boolean().optional() }).parse(req.body ?? {});
    return corrigirCmvDuplicadoDaCompra({ dryRun: body.dryRun !== false });
  });

  // se a edição destravou uma venda "paga na hora", o recebimento volta para o caixa no fim (deu certo ou não)
  app.addHook('onResponse', async (req) => {
    const id = (req as any).religarPagoNaHora as number | undefined;
    if (id) await prisma.$transaction((tx) => receberVendaPagaNaHora(tx, id), TRANSACAO_VENDA).catch((e) => req.log.error(e, 'religar pago na hora'));
  });
  // ---------------------------------------------------------------- listagem
  app.get('/api/v1/vendas', async (req) => {
    const q = listaQuery.parse(req.query);
    // vendedor/técnico: a lista é sempre só das próprias vendas (o filtro de vendedor da query é ignorado)
    const escopo = await whereVendasDoUsuario(req.user);
    const where: any = {
      tipo: q.tipo === 'TODOS' ? undefined : q.tipo,
      contatoId: q.contatoId,
      vendedorId: escopo.vendedorId ?? q.vendedorId,
      origem: q.origem,
      data: intervalo(q.dataInicial, q.dataFinal),
    };
    if (q.situacaoId) where.situacaoId = q.situacaoId;
    else if (q.situacoes?.length) where.situacaoId = { in: q.situacoes };
    if (q.comNota !== undefined) where.notaId = q.comNota ? { not: null } : null;
    if (q.pesquisa) {
      const p = q.pesquisa;
      const num = Number(p);
      const or: any[] = [{ contato: { nome: { contains: p } } }, { contato: { nome: { contains: p.toUpperCase() } } }, { contato: { nome: { contains: p.toLowerCase() } } }, { numeroPedidoLoja: { contains: p } }, { observacoes: { contains: p } }];
      if (Number.isInteger(num) && num > 0) or.push({ numero: num }, { id: num });
      where.OR = or;
    }
    const orderBy = q.ordem === 'numero' ? { numero: q.direcao } : q.ordem === 'total' ? { total: q.direcao } : [{ data: q.direcao }, { numero: q.direcao }];
    const [total, data, somaAgg] = await Promise.all([
      prisma.venda.count({ where }),
      prisma.venda.findMany({
        where,
        ...paginar(q),
        orderBy,
        select: {
          id: true, tipo: true, numero: true, data: true, dataPrevista: true, validade: true, aprovadoEm: true, origem: true, total: true, totalProdutos: true, notaId: true,
          estoqueLancado: true, contasLancadas: true, numeroPedidoLoja: true, criadoEm: true, vendedorId: true,
          vendaGerada: { select: { id: true, numero: true } },
          orcamento: { select: { id: true, numero: true } },
          // selo do robô de NF na lista ("Pronto pra NF")
          roboNf: { select: { status: true, erros: true } },
          ...includeLista,
        },
      }),
      prisma.venda.aggregate({ where, _sum: { total: true } }),
    ]);
    return { ...respostaPaginada(data, total, q), totais: { valor: somaAgg._sum.total || 0 }, resumo: await resumoLista(where, !!(q.situacaoId || q.situacoes?.length), req.user) };
  });

  // ---------------------------------------------------------------- detalhe
  // lucro/margem do fechamento só para o dono e a gerência (o vendedor lança os custos, mas não vê o lucro)
  const comFechamento = (req: { user: { perfil: string } }, v: Awaited<ReturnType<typeof vendaCompleta>>) => (req.user.perfil === 'ADMIN' || req.user.perfil === 'GERENTE' ? v : { ...v, fechamento: null, caixa: null });

  app.get('/api/v1/vendas/:id', async (req) => comFechamento(req, await vendaCompleta(idDe(req))));

  // ---------------------------------------------------------------- criar
  app.post('/api/v1/vendas', async (req, reply) => {
    const body = vendaSchema.parse(req.body);
    // sem cliente, a venda sai no Consumidor final — CPF e endereço não são obrigatórios para vender
    if (!body.contatoId) body.contatoId = await consumidorFinalId();
    // vendedor padrão = vendedor vinculado ao usuário logado (define a comissão default dos itens)
    if (body.vendedorId === undefined) {
      // lido do banco (o vínculo pode ter mudado depois do login; vendedor sem cadastro ganha um)
      const proprio = await vendedorDoUsuario(req.user.id);
      if (proprio) body.vendedorId = proprio;
    }
    // vendedor/técnico vende sempre no próprio nome (senão perderia o acesso à venda que acabou de fazer);
    // para passar a venda a um colega existe "Transferir vendedor"
    const restrito = await vendedorRestrito(req.user);
    if (restrito !== null && restrito > 0) body.vendedorId = restrito;
    // criar já numa situação final (Fechada / NF emitida) exige itens, forma de pagamento e vendedor.
    // Custo do produto não trava: item sem custo real fecha como custo pendente.
    // Dados fiscais do cliente ficam para a emissão da nota.
    if (body.tipo !== 'ORCAMENTO' && body.situacaoId) {
      const sit = await prisma.situacao.findUnique({ where: { id: body.situacaoId } });
      if (sit?.final && !sit.cancelamento) {
        const prep = await prepararVenda(prisma, body);
        const pend = pendenciasFinalizacao({ tipo: body.tipo, vendedorId: body.vendedorId ?? null, contato: prep.contato, itens: prep.itens as any, parcelas: prep.parcelas as any });
        if (pend.length) throw new AppError(mensagemFinalizacao(pend), 422, 'VENDA_INCOMPLETA', { pendencias: pend, contatoId: body.contatoId });
      }
    }
    const venda = await criarVenda(body, req.user.id);
    await auditar(req, body.tipo === 'ORCAMENTO' ? 'Orcamento' : 'Venda', venda.id, 'CRIAR', { numero: venda.numero, total: venda.total });
    return reply.code(201).send(comFechamento(req, await vendaCompleta(venda.id)));
  });

  // ---------------------------------------------------------------- alterar
  app.put('/api/v1/vendas/:id', async (req) => {
    const id = idDe(req);
    let atual = await carregarVenda(prisma, id);
    let bloqueada = atual.estoqueLancado || atual.contasLancadas;
    // venda travada só porque foi recebida automaticamente (pago na hora, estoque ainda não baixado):
    // desfaz o recebimento, deixa editar e recebe de novo no fim (hook onResponse)
    if (bloqueada && !atual.estoqueLancado && atual.tipo === 'PEDIDO' && (await soRecebimentoAutomatico(prisma, id))) {
      await prisma.$transaction(
        (tx) => acaoEstornarContas({ modulo: 'VENDA', entidadeId: id, tx, usuarioId: req.user.id, situacaoOrigemId: atual.situacaoId, situacaoDestinoId: atual.situacaoId }),
        TRANSACAO_VENDA,
      );
      (req as any).religarPagoNaHora = id;
      atual = await carregarVenda(prisma, id);
      bloqueada = atual.estoqueLancado || atual.contasLancadas;
    }

    if (bloqueada) {
      // só campos livres (observações / transporte)
      const parcial = vendaSchema.partial().parse(req.body);
      const enviados = Object.keys(req.body as object);
      const proibidos = enviados.filter((k) => !(CAMPOS_LIVRES as readonly string[]).includes(k));
      // tolera campos iguais aos atuais (frontend costuma enviar o objeto inteiro)
      const realmenteAlterados = proibidos.filter((k) => {
        if (k === 'itens') {
          const novos = parcial.itens || [];
          if (novos.length !== atual.itens.length) return true;
          return novos.some((n, i) => {
            const a = atual.itens[i];
            return (n.produtoId ?? null) !== a.produtoId || n.quantidade !== a.quantidade || n.valorUnitario !== a.valorUnitario || (n.desconto || 0) !== a.desconto || (n.descricao ?? a.descricao) !== a.descricao;
          });
        }
        if (k === 'parcelas') {
          const novas = parcial.parcelas || [];
          if (novas.length !== atual.parcelas.length) return true;
          return novas.some((n, i) => n.valor !== atual.parcelas[i].valor || (n.formaPagamentoId ?? null) !== atual.parcelas[i].formaPagamentoId || (n.dataVencimento && n.dataVencimento.getTime() !== atual.parcelas[i].dataVencimento.getTime()));
        }
        const novo = (parcial as any)[k];
        const velho = (atual as any)[k];
        if (novo instanceof Date && velho instanceof Date) return novo.getTime() !== velho.getTime();
        return novo !== undefined && novo !== velho && !(novo === null && velho === null) && !(novo === false && velho === false);
      });
      if (realmenteAlterados.length) {
        throw new AppError(
          `Venda com estoque/contas lançados: só é possível alterar observações e transporte (campos bloqueados: ${realmenteAlterados.join(', ')}). Estorne antes de editar.`,
          422,
          'VENDA_LANCADA',
          { bloqueados: realmenteAlterados },
        );
      }
      // só o que veio no corpo (o .partial() ainda aplica os defaults do schema e zeraria campos não enviados)
      const corpo = req.body as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const k of CAMPOS_LIVRES) if (k in corpo && (parcial as any)[k] !== undefined) data[k] = (parcial as any)[k];
      // custo interno dos itens pode ser lançado/corrigido mesmo com a venda fechada
      const custosItens = (parcial.itens || [])
        .map((n, i) => ({ n, a: atual.itens[i] }))
        .filter(({ n, a }) => a && n.custoUnitario !== undefined && (n.custoUnitario ?? null) !== (a.custoInformado ? a.custoUnitario : null));
      await prisma.$transaction(async (tx) => {
        if (custosItens.length) {
          const prods = await tx.produto.findMany({ where: { id: { in: custosItens.map(({ a }) => a.produtoId).filter((x): x is number => !!x) } }, select: { id: true, precoCusto: true } });
          const doCadastro = new Map(prods.map((p) => [p.id, p.precoCusto]));
          for (const { n, a } of custosItens) {
            const informado = n.custoUnitario !== null && n.custoUnitario !== undefined;
            await tx.vendaItem.update({ where: { id: a.id }, data: { custoUnitario: informado ? n.custoUnitario! : (a.produtoId ? doCadastro.get(a.produtoId) ?? 0 : 0), custoInformado: informado } });
          }
          const itens = await tx.vendaItem.findMany({ where: { vendaId: id }, select: { custoUnitario: true, quantidade: true } });
          data.custoTotal = arredondar(itens.reduce((s, i) => s + i.custoUnitario * i.quantidade, 0));
        }
        if (Object.keys(data).length) await tx.venda.update({ where: { id }, data });
        // custo ou frete informado depois do fechamento: gera (ou ajusta) a saída, sem duplicar
        if (atual.contasLancadas) await sincronizarSaidasDaVenda(tx, id);
      }, TRANSACAO_VENDA);
      await auditar(req, 'Venda', id, 'ALTERAR', { ...data, ...(custosItens.length ? { custosItens: custosItens.length } : {}) });
      return comFechamento(req, await vendaCompleta(id));
    }

    if (atual.nota && atual.nota.situacao === 'AUTORIZADA') {
      throw new AppError('Venda com NF-e autorizada não pode ser alterada.', 422, 'NOTA_AUTORIZADA');
    }

    // aceita body parcial: campos ausentes são mantidos da venda atual
    // (vendedor/técnico não trocam o vendedor da venda ao editar — para isso existe "Transferir vendedor")
    const corpoPut = { ...(req.body as Record<string, unknown>) };
    if ((await vendedorRestrito(req.user)) !== null) delete corpoPut.vendedorId;
    const body = vendaSchema.parse(mesclarComAtual(atual, corpoPut));
    if (!body.contatoId) body.contatoId = await consumidorFinalId();
    await prisma.$transaction(async (tx) => {
      const { itens, totais, parcelas, data, garantia } = await prepararVenda(tx, body);
      // parcelas: preserva as já vinculadas a conta (não há, pois contas não lançadas) → recria
      await tx.vendaItem.deleteMany({ where: { vendaId: id } });
      await tx.vendaParcela.deleteMany({ where: { vendaId: id } });
      await tx.venda.update({
        where: { id },
        data: {
          data,
          validade: atual.tipo === 'ORCAMENTO' ? body.validade ?? atual.validade : null,
          dataPrevista: body.dataPrevista,
          dataSaida: body.dataSaida,
          contatoId: body.contatoId,
          vendedorId: body.vendedorId ?? null,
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
      // se havia reserva, refaz com os novos itens
      if (await temReserva(id, tx)) {
        const ctx = { modulo: 'VENDA' as const, entidadeId: id, tx, usuarioId: req.user.id, situacaoOrigemId: atual.situacaoId, situacaoDestinoId: atual.situacaoId };
        await acaoLiberarReserva(ctx);
        await acaoReservarEstoque(ctx);
      }
    }, TRANSACAO_VENDA);
    await auditar(req, 'Venda', id, 'ALTERAR', { total: body.itens.length + ' itens' });
    // a data pode ter mudado: reavalia o período antigo e o novo
    const depois = await vendaCompleta(id);
    eventos.emitir('venda.alterada', { vendaId: id, data: atual.data, tipo: atual.tipo });
    if (+new Date(depois.data) !== +atual.data) eventos.emitir('venda.alterada', { vendaId: id, data: new Date(depois.data), tipo: atual.tipo });
    return comFechamento(req, depois);
  });

  // ---------------------------------------------------------------- excluir
  app.delete('/api/v1/vendas/:id', { preHandler: app.exigirPerfil('ADMIN', 'GERENTE') }, async (req) => {
    const id = idDe(req);
    let v = await prisma.venda.findUnique({ where: { id }, include: { nota: true } });
    if (!v) throw new NotFound('Venda');
    // venda só recebida automaticamente (pago na hora) e sem estoque baixado: tira do caixa e deixa excluir
    if (v.contasLancadas && !v.estoqueLancado && v.tipo === 'PEDIDO' && (await soRecebimentoAutomatico(prisma, id))) {
      const sit = v.situacaoId;
      await prisma.$transaction((tx) => acaoEstornarContas({ modulo: 'VENDA', entidadeId: id, tx, usuarioId: req.user.id, situacaoOrigemId: sit, situacaoDestinoId: sit }), TRANSACAO_VENDA);
      v = (await prisma.venda.findUnique({ where: { id }, include: { nota: true } }))!;
    }
    // NF-e autorizada existe na SEFAZ: apagar aqui deixaria a nota órfã e a loja sem o pedido
    // que a originou. Primeiro se cancela a nota na SEFAZ; depois a venda pode ser excluída.
    if (v.nota && v.nota.situacao === 'AUTORIZADA') {
      throw new AppError(
        `A venda nº ${v.numero} tem NF-e ${v.nota.numero ? `nº ${v.nota.numero} ` : ''}autorizada na SEFAZ e não pode ser apagada. Cancele a nota na SEFAZ primeiro — depois dá para excluir.`,
        422,
        'NOTA_AUTORIZADA',
      );
    }

    // ADMIN pode limpar venda de teste/cancelada que já movimentou estoque ou financeiro: o
    // sistema ESTORNA antes de apagar, para o estoque e o caixa não ficarem com o lançamento
    // de uma venda que não existe mais. O estorno recusa sozinho (com o motivo) quando há
    // dinheiro realmente recebido ou credor já pago — nesse caso nada é apagado.
    if ((v.estoqueLancado || v.contasLancadas) && req.user.perfil === 'ADMIN') {
      const sit = v.situacaoId;
      const ctx = { modulo: 'VENDA' as const, entidadeId: id, usuarioId: req.user.id, situacaoOrigemId: sit, situacaoDestinoId: sit };
      await prisma.$transaction(async (tx) => {
        if (v!.contasLancadas) await acaoEstornarContas({ ...ctx, tx });
        if (v!.estoqueLancado) await acaoEstornarEstoque({ ...ctx, tx });
      }, TRANSACAO_VENDA);
      v = (await prisma.venda.findUnique({ where: { id }, include: { nota: true } }))!;
    }
    if (v.estoqueLancado || v.contasLancadas) {
      throw new AppError(
        req.user.perfil === 'ADMIN'
          ? 'Não consegui estornar o estoque/as contas desta venda, então ela não foi apagada. Estorne pela tela da venda e tente de novo.'
          : 'Venda com estoque/contas lançados não pode ser excluída. Estorne (ou cancele) antes — ou peça ao administrador.',
        422,
        'VENDA_LANCADA',
      );
    }
    const compraDesfeita: CompraDesfeita | null = await prisma.$transaction(async (tx) => {
      await acaoLiberarReserva({ modulo: 'VENDA', entidadeId: id, tx, usuarioId: req.user.id, situacaoOrigemId: v.situacaoId, situacaoDestinoId: v.situacaoId });
      await tx.comissao.deleteMany({ where: { vendaId: id, status: { not: 'PAGA' } } });
      await tx.historicoSituacao.deleteMany({ where: { entidadeTipo: moduloDe(v.tipo), entidadeId: id } });
      // venda gerada de um orçamento: desvincula (o orçamento fica no histórico)
      await tx.venda.updateMany({ where: { orcamentoId: id }, data: { orcamentoId: null } });
      if (v.notaId) {
        await tx.venda.update({ where: { id }, data: { notaId: null } });
        if (v.nota && v.nota.situacao === 'PENDENTE') await tx.notaFiscal.delete({ where: { id: v.notaId } });
      }
      // a compra registrada ao finalizar esta venda (e o pagamento automático dela) vai embora junto
      const compra = v.tipo === 'PEDIDO' ? await desfazerCompraDaVenda(tx, { id, numero: v.numero }, req.user.id, 'excluir') : null;
      await tx.venda.delete({ where: { id } });
      // contas a receber canceladas (sem nenhum recebimento) da venda excluída não ficam órfãs
      await tx.contaReceber.deleteMany({ where: { origemTipo: 'VENDA', origemId: id, situacao: 'CANCELADO', valorRecebido: 0 } });
      return compra;
    }, TRANSACAO_VENDA);
    await auditar(req, v.tipo === 'ORCAMENTO' ? 'Orcamento' : 'Venda', id, 'EXCLUIR', { numero: v.numero, compra: compraDesfeita ? { numero: compraDesfeita.numero, desfeita: compraDesfeita.desfeita, motivo: compraDesfeita.motivo } : undefined });
    eventos.emitir('venda.alterada', { vendaId: id, data: v.data, tipo: v.tipo });
    return { ok: true, compra: compraDesfeita };
  });

  // ---------------------------------------------------------------- situação / ações
  app.post('/api/v1/vendas/:id/situacao', async (req) => {
    const id = idDe(req);
    const body = situacaoBody.parse(req.body);
    if (body.forcar && req.user.perfil !== 'ADMIN' && req.user.perfil !== 'GERENTE') throw new AppError('Somente ADMIN/GERENTE pode forçar transições.', 403, 'SEM_PERMISSAO');
    const atual = await prisma.venda.findUnique({ where: { id }, select: { tipo: true, situacao: { select: { cancelamento: true } } } });
    if (!atual) throw new NotFound('Venda');
    // "Convertido em venda" no seletor de situação TEM que criar o pedido. Antes só trocava o rótulo
    // e o orçamento ficava marcado sem venda nenhuma.
    if (atual.tipo === 'ORCAMENTO') {
      const destino = await prisma.situacao.findUnique({ where: { id: body.situacaoId } });
      if (destino?.modulo === 'ORCAMENTO' && situacaoConverteOrcamento(destino)) {
        const existente = await vendaGeradaDoOrcamento(id);
        if (!existente && !atual.situacao.cancelamento) {
          const { venda, situacao } = await converterOrcamento(id, { usuarioId: req.user.id });
          const acoesIniciais = await rodarAcoesIniciais(venda.id, situacao.acoes, req.user.id);
          await auditar(req, 'Orcamento', id, 'ACAO', { acao: 'converter', vendaId: venda.id, numeroVenda: venda.numero, pelaSituacao: destino.nome });
          eventos.emitir('venda.criada', { vendaId: venda.id, usuarioId: req.user.id });
          const orc = await prisma.venda.findUnique({ where: { id }, select: { situacao: { select: { id: true, nome: true, cor: true } } } });
          return { situacao: orc?.situacao ?? { id: destino.id, nome: destino.nome, cor: destino.cor }, acoesExecutadas: acoesIniciais, alterado: true, venda: { id: venda.id, numero: venda.numero } };
        }
        if (existente) {
          const r = await mudarSituacao({ modulo: 'ORCAMENTO', entidadeId: id, situacaoDestinoId: body.situacaoId, usuarioId: req.user.id, observacao: body.observacao, forcar: true });
          return { situacao: { id: r.situacao.id, nome: r.situacao.nome, cor: r.situacao.cor }, acoesExecutadas: r.acoes, alterado: r.alterado, venda: existente, compra: null };
        }
      }
    }
    let forcar = body.forcar;
    if (atual.tipo !== 'ORCAMENTO') {
      const destino = await prisma.situacao.findUnique({ where: { id: body.situacaoId } });
      // finalizar (Fechada / NF emitida): só com a venda completa, e vale a partir de qualquer situação, para qualquer perfil
      if (destino?.modulo === 'VENDA' && destino.final && !destino.cancelamento) {
        await exigirVendaCompleta(id);
        forcar = true;
      }
    }
    const r = await mudarSituacao({ modulo: moduloDe(atual.tipo), entidadeId: id, situacaoDestinoId: body.situacaoId, usuarioId: req.user.id, observacao: body.observacao, forcar });
    const compra = (r.extras?.compra as CompraDesfeita | undefined) ?? null;
    await auditar(req, 'Venda', id, 'SITUACAO', { para: r.situacao.nome, acoes: r.acoes, compra: compra ? { numero: compra.numero, desfeita: compra.desfeita, motivo: compra.motivo } : undefined });
    return { situacao: { id: r.situacao.id, nome: r.situacao.nome, cor: r.situacao.cor }, acoesExecutadas: r.acoes, alterado: r.alterado, compra };
  });

  // ---------------------------------------------------------------- finalizar venda
  /** O que falta para finalizar (a tela pergunta "Deseja finalizar?" ou mostra a lista com links). */
  app.get('/api/v1/vendas/:id/finalizacao', async (req) => {
    const id = idDe(req);
    const v = await carregarVenda(prisma, id);
    const pendencias = pendenciasFinalizacao(v as any);
    const destino = await situacaoFinalizar();
    // itens consignados: a compra já existe e o pagamento ao consignante sai pela consignação
    const produtoIds = v.itens.map((i: any) => i.produtoId).filter((x: any): x is number => !!x);
    const consignados = produtoIds.length ? await prisma.consignacao.findMany({ where: { produtoId: { in: produtoIds } }, select: { id: true, numero: true, descricao: true, valorConsignante: true, produtoId: true, status: true } }) : [];
    const idsConsignados = new Set(consignados.map((c) => c.produtoId));
    const custoProdutos = arredondar(v.itens.filter((i: any) => !idsConsignados.has(i.produtoId)).reduce((s: number, i: any) => s + (i.custoUnitario || 0) * i.quantidade, 0));
    const compraRegistrada = await compraDaVenda(v.numero);
    return { consignados: consignados.map(({ produtoId, ...c }) => c), podeFinalizar: !pendencias.length, pendencias, jaFinalizada: !!v.situacao.final && !v.situacao.cancelamento, situacaoAtual: { id: v.situacao.id, nome: v.situacao.nome }, destino: { id: destino.id, nome: destino.nome, cor: destino.cor }, contatoId: v.contatoId, custoProdutos, compraRegistrada, caixa: await resumoCaixaDaVenda(prisma, id), parcelas: await parcelasParaFinalizar(id), formas: await formasParaFinalizar(), carne: { ...(await previaCarneVenda(v.contatoId ?? null)), taxaEscolhida: (v as any).carneTaxaPct ?? null } };
  });

  /** Finaliza (vai para "Fechada") a partir de qualquer situação, desde que a venda esteja completa. */
  app.post('/api/v1/vendas/:id/finalizar', async (req) => {
    const id = idDe(req);
    const body = z
      .object({
        observacao: z.string().max(500).nullish(),
        /** registrar o pedido de compra da mercadoria (com o custo da venda) e se já está paga */
        compra: z
          .object({
            fornecedorId: z.coerce.number().int().positive().nullish(),
            paga: z.boolean(),
            contaFinanceiraId: z.coerce.number().int().positive().nullish(),
            vencimento: dataSchema.nullish(),
            /** compra paga com a forma "Crédito bancário" (Lumicred paga; devolução + taxa no contas a pagar) */
            creditoBancario: z.boolean().nullish(),
          })
          .nullish(),
        /** onde entrou o dinheiro de cada parcela (ou se fica em aberto) */
        recebimentos: z
          .array(z.object({ parcelaId: z.coerce.number().int().positive(), formaPagamentoId: z.coerce.number().int().positive().nullish(), recebido: z.boolean(), contaFinanceiraId: z.coerce.number().int().positive().nullish(), creditoPagador: z.enum(['CLIENTE', 'LOJA']).nullish() }))
          .nullish(),
        /** carnê próprio: juros ao mês escolhidos na hora (vazio = pelo risco do cliente) */
        carne: z.object({ taxaPct: z.coerce.number().min(0).max(30).nullish() }).nullish(),
      })
      .parse(req.body ?? {});
    const v = await exigirVendaCompleta(id);
    exigirPedido(v, 'ser finalizado');
    const destino = await situacaoFinalizar();
    if (v.situacao.final && !v.situacao.cancelamento) return { situacao: { id: v.situacao.id, nome: v.situacao.nome, cor: v.situacao.cor }, acoesExecutadas: [], alterado: false };
    // confere as escolhas de pagamento antes de lançar qualquer coisa
    if (body.recebimentos?.length) await validarRecebimentosFinalizacao(id, body.recebimentos);
    if (body.carne) await prisma.venda.update({ where: { id }, data: { carneTaxaPct: body.carne.taxaPct ?? null } });
    // primeiro a compra (entra no estoque e fica ligada à venda), depois a venda baixa o estoque
    let compra: Awaited<ReturnType<typeof registrarCompraDaVenda>> | null = null;
    if (body.compra) {
      compra = await registrarCompraDaVenda(id, body.compra, req.user.id);
      if (compra.compra) await auditar(req, 'Compra', compra.compra.id, 'CRIAR', { numero: compra.compra.numero, deVenda: v.numero, paga: compra.paga, jaExistia: compra.jaExistia });
    }
    const r = await mudarSituacao({ modulo: 'VENDA', entidadeId: id, situacaoDestinoId: destino.id, usuarioId: req.user.id, observacao: body.observacao || 'Venda finalizada', forcar: true });
    await auditar(req, 'Venda', id, 'SITUACAO', { para: r.situacao.nome, acoes: r.acoes, finalizar: true });
    // garante as contas lançadas (pago na hora) e põe cada recebimento no banco escolhido
    const recebimentos = body.recebimentos?.length
      ? await aplicarRecebimentosFinalizacao(id, body.recebimentos)
      : await prisma.$transaction((tx) => receberVendaPagaNaHora(tx, id, req.user.id, { mesmoComContasLancadas: true }), TRANSACAO_VENDA);
    // cobrança no Asaas sozinha, quando ligado em Configurações → Asaas. Nunca derruba a
    // venda: se o Asaas falhar, a venda segue finalizada e o vendedor gera a cobrança à mão.
    const cobrancaAsaas = await cobrancaAutomatica(id).catch(() => null);
    if (cobrancaAsaas) await auditar(req, 'Venda', id, 'ACAO', { acao: 'cobranca-asaas-automatica', cobrancaId: cobrancaAsaas.id });
    return { situacao: { id: r.situacao.id, nome: r.situacao.nome, cor: r.situacao.cor }, acoesExecutadas: r.acoes, alterado: r.alterado, compra, recebimentos, cobrancaAsaas };
  });

  /** Contato "Consumidor Final" (cria se não existir) — botão da tela de venda. */
  app.get('/api/v1/vendas/consumidor-final', async () => {
    const id = await consumidorFinalId();
    return prisma.contato.findUnique({ where: { id } });
  });

  app.post('/api/v1/vendas/:id/acoes', async (req) => {
    const id = idDe(req);
    const body = acoesBody.parse(req.body);
    exigirPedido(await carregarVenda(prisma, id), 'lançar estoque/contas');
    await executarAcoes('VENDA', id, body.acoes as Acao[], req.user.id);
    await auditar(req, 'Venda', id, 'ACAO', { acoes: body.acoes });
    const v = await vendaCompleta(id);
    return { acoesExecutadas: body.acoes, venda: comFechamento(req, v) };
  });

  // ---------------------------------------------------------------- NF-e
  // checklist da NF: tudo o que falta, com o link de onde corrigir
  app.get('/api/v1/vendas/:id/nfe/verificar', async (req) => {
    const modelo = Number((req.query as any)?.modelo) === 65 ? 65 : 55;
    return verificarNfeDaVenda(prisma, idDe(req), modelo);
  });

  app.post('/api/v1/vendas/:id/gerar-nfe', async (req, reply) => {
    const id = idDe(req);
    const body = gerarNfeBody.parse(req.body || {});
    exigirPedido(await carregarVenda(prisma, id), 'emitir nota fiscal');
    const nota = await prisma.$transaction((tx) => gerarNfeDaVenda(tx, id, body.modelo as 55 | 65, body.informacoesComplementares), TRANSACAO_VENDA);
    await auditar(req, 'Venda', id, 'ACAO', { acao: 'gerarNfe', notaId: nota.id, modelo: body.modelo });
    return reply.code(201).send({ notaId: nota.id, numero: nota.numero, serie: nota.serie, modelo: nota.modelo, situacao: nota.situacao });
  });

  // ---------------------------------------------------------------- notificar
  app.post('/api/v1/vendas/:id/notificar', async (req, reply) => {
    const id = idDe(req);
    const body = notificarBody.parse(req.body);
    const v = await carregarVenda(prisma, id);
    const vars = await variaveisTemplate({
      tipo: 'VENDA',
      id: v.id,
      numero: v.numero,
      situacao: v.situacao.nome,
      total: v.total,
      data: v.data,
      contato: v.contato,
      itens: v.itens.map((i) => ({ descricao: i.descricao, quantidade: i.quantidade, total: i.total })),
      vendedor: v.vendedor?.nome,
      validade: v.validade,
      tipoDocumento: v.tipo === 'ORCAMENTO' ? 'Orçamento' : 'Pedido',
    });
    // anexo: pedido pelo usuário ou pelo template (anexarPdf) → gera/atualiza o PDF em storage/pedidos
    let anexoPath: string | null = null;
    const template = body.templateId ? await prisma.templateNotificacao.findUnique({ where: { id: body.templateId } }) : null;
    if (body.anexarPdf || template?.anexarPdf) anexoPath = await gravarPdfVenda(v);
    const n = await enfileirarNotificacao({
      canal: body.canal,
      templateId: body.templateId,
      mensagem: body.mensagem,
      assunto: body.assunto,
      origemTipo: 'VENDA',
      origemId: v.id,
      contatoId: v.contatoId,
      contato: v.contato,
      vars,
      anexoPath,
    });
    // orçamento "Em aberto" enviado ao cliente → situação "Enviado" (quando a transição existe)
    if (v.tipo === 'ORCAMENTO' && v.situacao.nome === 'Em aberto') {
      const enviado = await prisma.situacao.findFirst({ where: { modulo: 'ORCAMENTO', nome: 'Enviado', ativo: true } });
      if (enviado) await mudarSituacao({ modulo: 'ORCAMENTO', entidadeId: id, situacaoDestinoId: enviado.id, usuarioId: req.user.id, forcar: true, observacao: `Enviado por ${body.canal === 'EMAIL' ? 'e-mail' : 'WhatsApp'}` }).catch(() => undefined);
    }
    // Envia AGORA e devolve o resultado. Antes a mensagem só entrava na fila e quem
    // clicava ficava sem saber se saiu — com o WhatsApp fora do ar ela podia sair horas
    // depois. Agora a tela diz na hora: enviado, ou o motivo de não ter saído.
    const r = await enviarNotificacao({ ...n, tentativas: 0 }).catch(() => ({ status: 'PENDENTE' as const, erro: 'Falha inesperada no envio' }));
    await auditar(req, v.tipo === 'ORCAMENTO' ? 'Orcamento' : 'Venda', id, 'ACAO', { acao: 'notificar', canal: body.canal, notificacaoId: n.id, anexo: !!anexoPath, envio: r.status });
    return reply.code(201).send({ ...n, status: r.status, erro: r.erro });
  });

  // ---------------------------------------------------------------- imprimir
  app.get('/api/v1/vendas/:id/imprimir', async (req, reply) => {
    const v = await carregarVenda(prisma, idDe(req));
    return responderHtml(reply, await htmlVenda(v));
  });

  // PDF do pedido/orçamento (mesmo conteúdo da impressão) — ?download=1 força o download
  app.get('/api/v1/vendas/:id/pdf', async (req, reply) => {
    const v = await carregarVenda(prisma, idDe(req));
    const download = String((req.query as any)?.download || '') === '1';
    const buf = await pdfVenda(v);
    return reply
      .type('application/pdf')
      .header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${nomeArquivoPdf(v)}"`)
      .send(buf);
  });

  // ---------------------------------------------------------------- orçamento: aprovar / converter em venda
  app.post('/api/v1/vendas/:id/aprovar', async (req) => {
    const id = idDe(req);
    const body = aprovarBody.parse(req.body || {});
    const r = await aprovarOrcamento(id, { aprovadoPor: body.aprovadoPor || req.user.nome, observacao: body.observacao, usuarioId: req.user.id });
    await auditar(req, 'Orcamento', id, 'ACAO', { acao: 'aprovar', aprovadoPor: body.aprovadoPor || req.user.nome });
    return { ok: true, ...r, orcamento: comFechamento(req, await vendaCompleta(id)) };
  });

  app.post('/api/v1/vendas/:id/converter', async (req, reply) => {
    const id = idDe(req);
    const body = converterBody.parse(req.body || {});
    const { venda, situacao } = await converterOrcamento(id, { usuarioId: req.user.id, situacaoId: body.situacaoId });
    // a venda já está gravada: falha ao reservar estoque não pode fazer a tela achar que não virou venda
    await rodarAcoesIniciais(venda.id, situacao.acoes, req.user.id);
    await auditar(req, 'Orcamento', id, 'ACAO', { acao: 'converter', vendaId: venda.id, numeroVenda: venda.numero });
    eventos.emitir('venda.criada', { vendaId: venda.id, usuarioId: req.user.id });
    return reply.code(201).send(comFechamento(req, await vendaCompleta(venda.id)));
  });

  // ---------------------------------------------------------------- transferir para outro vendedor
  // ---------------------------------------------------------------- link de pagamento (Mercado Pago)
  /** O vendedor gera o link do Mercado Pago dentro do pedido (padrão: total da venda, até 12x, juros do cliente). */
  app.post('/api/v1/vendas/:id/link-pagamento', async (req) => {
    const id = idDe(req);
    const body = z
      .object({
        valor: z.coerce.number().positive().nullish(),
        /** só os testes mandam true, e só vale com MERCADOPAGO_MOCK — não gera cobrança */
        simulacao: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const v = await prisma.venda.findUnique({ where: { id }, include: { contato: { select: { nome: true, email: true } } } });
    if (!v) throw new NotFound('Venda');
    const valor = body.valor ?? v.total;
    const link = await criarLinkPagamento({
      referencia: `venda-${v.id}`,
      titulo: `${v.tipo === 'ORCAMENTO' ? 'Orçamento' : 'Pedido'} nº ${v.numero} — Balão da Informática`,
      valor,
      email: v.contato?.email,
      nome: v.contato?.nome,
      simulacao: body.simulacao === true,
    });
    await prisma.venda.update({
      where: { id },
      data: { linkPagamentoUrl: link.url, linkPagamentoId: link.id, linkPagamentoValor: link.valor, linkPagamentoEm: new Date() },
    });
    await auditar(req, 'Venda', id, 'ACAO', { acao: 'link-pagamento', valor: link.valor });
    return { url: link.url, valor: link.valor, ...(link.preferencia ? { preferencia: link.preferencia } : {}) };
  });

  // ------------------------------------------------------- cobrança no Asaas (boleto / PIX / cartão)
  /** Gera a cobrança no Asaas a partir do pedido e devolve o link para mandar ao cliente. */
  app.post('/api/v1/vendas/:id/cobranca-asaas', async (req) => {
    const id = idDe(req);
    const body = z
      .object({
        forma: z.enum(['BOLETO', 'PIX', 'CREDIT_CARD', 'UNDEFINED']).optional(),
        vencimento: dataSchema.optional(),
        parcelas: z.coerce.number().int().min(1).max(21).optional(),
      })
      .parse(req.body ?? {});
    const c = await gerarCobrancaDaVenda(id, { forma: body.forma, vencimento: body.vencimento ?? undefined, parcelas: body.parcelas });
    await auditar(req, 'Venda', id, 'ACAO', { acao: 'cobranca-asaas', cobrancaId: c.id, valor: c.valor });
    return c;
  });

  /** Relê o status da cobrança no Asaas (pago, vencido, aguardando). */
  app.get('/api/v1/vendas/:id/cobranca-asaas', async (req) => atualizarCobrancaDaVenda(idDe(req)));

  app.delete('/api/v1/vendas/:id/cobranca-asaas', async (req) => {
    const id = idDe(req);
    const r = await cancelarCobrancaDaVenda(id);
    await auditar(req, 'Venda', id, 'ACAO', { acao: 'cobranca-asaas-cancelada' });
    return r;
  });

  app.post('/api/v1/vendas/:id/transferir-vendedor', async (req) => {
    const id = idDe(req);
    const body = transferirVendedorBody.parse(req.body);
    // vendedor só repassa as próprias vendas (ou as sem vendedor); gestão transfere qualquer uma
    if (req.user.perfil === 'VENDEDOR' || req.user.perfil === 'TECNICO') {
      const v = await prisma.venda.findUnique({ where: { id }, select: { vendedorId: true } });
      if (v && v.vendedorId && v.vendedorId !== req.user.vendedorId) throw new AppError('Você só pode transferir as suas próprias vendas.', 403, 'SEM_PERMISSAO');
    }
    const r = await transferirVendedor(id, body.vendedorId, req.user.id);
    await auditar(req, 'Venda', id, 'ACAO', { acao: 'transferirVendedor', vendedorId: body.vendedorId, observacao: body.observacao });
    return { ok: true, alterado: r.alterado, venda: comFechamento(req, await vendaCompleta(id)) };
  });

  // ---------------------------------------------------------------- duplicar (clonar)
  app.post('/api/v1/vendas/:id/duplicar', async (req, reply) => {
    const id = idDe(req);
    const orig = await carregarVenda(prisma, id);
    const tipo = orig.tipo === 'ORCAMENTO' ? 'ORCAMENTO' : 'PEDIDO';
    const rotulo = tipo === 'ORCAMENTO' ? 'orçamento' : 'venda';
    const validade = tipo === 'ORCAMENTO' ? new Date(hojeMeioDia().getTime() + 7 * 86400000) : null;
    const { venda: nova } = await prisma.$transaction(
      (tx) => copiarVenda(tx, orig, { tipo, usuarioId: req.user.id, observacoesInternas: `Clonada do ${rotulo} nº ${orig.numero}`, validade, historicoObs: `Clonada do ${rotulo} nº ${orig.numero}` }),
      TRANSACAO_VENDA,
    );
    await auditar(req, tipo === 'ORCAMENTO' ? 'Orcamento' : 'Venda', nova.id, 'CRIAR', { duplicadaDe: orig.numero, numero: nova.numero });
    if (tipo === 'PEDIDO') eventos.emitir('venda.criada', { vendaId: nova.id, usuarioId: req.user.id });
    eventos.emitir('venda.alterada', { vendaId: nova.id, data: nova.data, tipo: nova.tipo });
    return reply.code(201).send(comFechamento(req, await vendaCompleta(nova.id)));
  });

  // ---------------------------------------------------------------- gerar parcelas (não salva)
  app.post('/api/v1/vendas/:id/gerar-parcelas', async (req) => {
    const id = idDe(req);
    const body = gerarParcelasBody.parse(req.body);
    let total = body.total;
    if (total === undefined) {
      const v = await prisma.venda.findUnique({ where: { id }, select: { total: true } });
      if (!v) throw new NotFound('Venda');
      total = v.total;
    }
    const parcelas = gerarParcelas(total, body.quantidade, body.primeiroVencimento || hojeMeioDia(), body.intervaloDias, body.formaPagamentoId ?? null);
    return { total, parcelas };
  });

  // utilitário: gerar parcelas sem venda (usado pelo formulário antes de salvar)
  app.post('/api/v1/vendas/gerar-parcelas', async (req) => {
    const body = gerarParcelasBody.extend({ total: z.coerce.number().min(0) }).parse(req.body);
    return { total: body.total, parcelas: gerarParcelas(body.total, body.quantidade, body.primeiroVencimento || hojeMeioDia(), body.intervaloDias, body.formaPagamentoId ?? null) };
  });
}

/** Monta o body completo do PUT a partir da venda atual + campos enviados (permite PUT parcial). */
function mesclarComAtual(atual: Awaited<ReturnType<typeof carregarVenda>>, body: Record<string, unknown>) {
  const base: Record<string, unknown> = {
    contatoId: atual.contatoId,
    vendedorId: atual.vendedorId,
    data: atual.data,
    dataPrevista: atual.dataPrevista,
    dataSaida: atual.dataSaida,
    validade: atual.validade,
    depositoId: atual.depositoId,
    origem: atual.origem,
    numeroPedidoLoja: atual.numeroPedidoLoja,
    categoriaFinanceiraId: atual.categoriaFinanceiraId,
    observacoes: atual.observacoes,
    observacoesInternas: atual.observacoesInternas,
    descontoTipo: atual.descontoTipo,
    descontoValor: atual.descontoValor,
    frete: atual.frete,
    outrasDespesas: atual.outrasDespesas,
    custoLogistica: atual.custoLogistica,
    transportadoraId: atual.transportadoraId,
    fretePorConta: atual.fretePorConta,
    quantidadeVolumes: atual.quantidadeVolumes,
    pesoBruto: atual.pesoBruto,
    garantiaValor: atual.garantiaValor,
    garantiaUnidade: atual.garantiaUnidade,
    itens: atual.itens.map((i) => ({ produtoId: i.produtoId, codigo: i.codigo, descricao: i.descricao, unidade: i.unidade, quantidade: i.quantidade, valorUnitario: i.valorUnitario, desconto: i.desconto, comissaoPct: i.comissaoPct, custoUnitario: i.custoInformado ? i.custoUnitario : null, numeroSerie: i.numeroSerie, garantiaValor: i.garantiaValor, garantiaUnidade: i.garantiaUnidade, garantiaMeses: i.garantiaMeses })),
    parcelas: atual.parcelas.map((p) => ({ dataVencimento: p.dataVencimento, valor: p.valor, formaPagamentoId: p.formaPagamentoId, observacoes: p.observacoes, parcelasCartao: p.parcelasCartao, creditoPagador: p.creditoPagador })),
  };
  const { situacaoId: _s, tipo: _t, ...resto } = body;
  for (const [k, v] of Object.entries(resto)) if (v !== undefined) base[k] = v;
  // se o total muda e as parcelas não foram enviadas, descarta as parcelas antigas (serão regeradas à vista)
  const mudaTotal = ['itens', 'descontoValor', 'descontoTipo', 'frete', 'outrasDespesas'].some((k) => resto[k] !== undefined);
  if (mudaTotal && resto.parcelas === undefined) base.parcelas = [];
  return base;
}
