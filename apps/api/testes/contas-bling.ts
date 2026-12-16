/**
 * CONTAS A PAGAR COMO NO BLING (pedidos da Júlia, 15 e 16/12/2026)
 * - filtros "A vencer" e "Vencendo hoje" na situação;
 * - quadro "Informações": quantidade e valor total do filtro;
 * - pedido de compra em aberto lança as parcelas no contas a pagar sem precisar fechar a compra.
 *   npx tsx testes/contas-bling.ts http://localhost:3333
 */
import { encerrar, entrar, hoje, igual, secao, SUF, verifica } from './lib.js';

function daqui(n: number) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function main() {
  const adm = await entrar('admin@balao.info', 'admin123');
  adm.nome = 'ADMIN';
  const forn = await adm.post('/contatos', { nome: `Fornecedor Bling ${SUF}`, tipo: 'FORNECEDOR', tipoPessoa: 'J' }, 201);

  secao('Filtros A vencer / Vencendo hoje e o quadro Informações');
  await adm.post('/contas-pagar', { descricao: `Vencida ${SUF}`, contatoId: forn.id, vencimento: daqui(-1), valor: 100 }, 201);
  await adm.post('/contas-pagar', { descricao: `Hoje ${SUF}`, contatoId: forn.id, vencimento: hoje(), valor: 200 }, 201);
  await adm.post('/contas-pagar', { descricao: `Amanha ${SUF}`, contatoId: forn.id, vencimento: daqui(1), valor: 300 }, 201);

  const todas = await adm.get(`/contas-pagar?contatoId=${forn.id}`);
  verifica(todas.meta.total === 3, 'as 3 contas aparecem sem filtro de situação', todas.meta.total);
  verifica(todas.totais.quantidade === 3, 'Informações: quantidade = 3', todas.totais.quantidade);
  verifica(igual(todas.totais.valorTotal, 600), 'Informações: valor total = 600', todas.totais.valorTotal);
  verifica(igual(todas.totais.saldoTotal, 600), 'Informações: saldo em aberto = 600', todas.totais.saldoTotal);

  const aVencer = await adm.get(`/contas-pagar?contatoId=${forn.id}&situacao=A_VENCER`);
  const descA = aVencer.data.map((c: any) => c.descricao).sort();
  verifica(aVencer.meta.total === 2 && descA.join('|') === `Amanha ${SUF}|Hoje ${SUF}`, 'A vencer = hoje + amanhã (sem a vencida)', descA);
  verifica(aVencer.totais.quantidade === 2 && igual(aVencer.totais.valorTotal, 500), 'Informações acompanham o filtro A vencer (2 · 500)', aVencer.totais);

  const vHoje = await adm.get(`/contas-pagar?contatoId=${forn.id}&situacao=VENCENDO_HOJE`);
  verifica(vHoje.meta.total === 1 && vHoje.data[0]?.descricao === `Hoje ${SUF}`, 'Vencendo hoje = só a de hoje', vHoje.data.map((c: any) => c.descricao));

  const atr = await adm.get(`/contas-pagar?contatoId=${forn.id}&situacao=ATRASADO`);
  verifica(atr.meta.total === 1 && atr.data[0]?.descricao === `Vencida ${SUF}`, 'Atrasadas continua só com a vencida', atr.meta.total);

  secao('Pedido de compra em aberto lança as parcelas no contas a pagar');
  const formas: any[] = await adm.get('/formas-pagamento');
  const forma = formas[0];
  const compra = await adm.post(
    '/compras',
    {
      fornecedorId: forn.id,
      itens: [{ descricao: `SSD 240GB ${SUF}`, quantidade: 1, valorUnitario: 280 }],
      parcelas: [
        { dataVencimento: daqui(2), valor: 140, formaPagamentoId: forma?.id ?? null },
        { dataVencimento: daqui(32), valor: 140, formaPagamentoId: forma?.id ?? null },
      ],
    },
    201,
  );
  verifica(compra.contasLancadas === false, 'compra nova em aberto ainda sem contas', compra.contasLancadas);
  const r = await adm.post(`/compras/${compra.id}/acoes`, { acoes: ['lancarContas'] });
  verifica(r.compra.contasLancadas === true, 'ação "Lançar contas" marca a compra como lançada', r.compra.contasLancadas);
  verifica(r.compra.situacao?.nome === compra.situacao?.nome, 'a situação da compra não muda ao lançar as contas', r.compra.situacao?.nome);
  const daCompra = await adm.get(`/contas-pagar?origemTipo=COMPRA&origemId=${compra.id}`);
  verifica(daCompra.meta.total === 2, 'as 2 parcelas viraram contas a pagar', daCompra.meta.total);
  verifica(daCompra.data.every((c: any) => c.situacao === 'ABERTO' && igual(c.valor, 140)), 'parcelas em aberto com 140 cada', daCompra.data.map((c: any) => [c.situacao, c.valor]));
  const aVencer2 = await adm.get(`/contas-pagar?contatoId=${forn.id}&situacao=A_VENCER`);
  verifica(aVencer2.meta.total === 4, 'as parcelas da compra aparecem em A vencer', aVencer2.meta.total);
  const de2 = await adm.post(`/compras/${compra.id}/acoes`, { acoes: ['lancarContas'] });
  const daCompra2 = await adm.get(`/contas-pagar?origemTipo=COMPRA&origemId=${compra.id}`);
  verifica(de2.compra.contasLancadas === true && daCompra2.meta.total === 2, 'lançar de novo não duplica', daCompra2.meta.total);

  encerrar('Contas a pagar como no Bling');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
