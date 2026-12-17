/**
 * BAIXA PARCIAL DE CONTAS A PAGAR E A RECEBER
 * Pagar/receber em partes, acumular o que já foi pago, ver o histórico, estornar só um lançamento
 * e quitar o restante. Totalizadores de em aberto, parciais e atrasadas usam o saldo que falta.
 *   npx tsx testes/baixa-parcial.ts http://localhost:3333
 */
import { diasAtras, encerrar, entrar, hoje, igual, secao, SUF, verifica } from './lib.js';

async function main() {
  const adm = await entrar('admin@balao.info', 'admin123');
  adm.nome = 'ADMIN';

  const contas: any[] = await adm.get('/contas-financeiras');
  const cf = contas.find((c) => c.padrao) ?? contas[0];
  const saldoCaixa = async () => (await adm.get('/contas-financeiras')).find((c: any) => c.id === cf.id).saldoAtual as number;

  const conta = await adm.post('/contas-pagar', { descricao: `Fornecedor parcial ${SUF}`, vencimento: hoje(), valor: 1000 }, 201);
  const caixa0 = await saldoCaixa();

  secao('Pagar uma parte da conta');
  const r1 = await adm.post(`/contas-pagar/${conta.id}/baixar`, { valor: 300, data: hoje(), contaFinanceiraId: cf.id });
  verifica(r1.conta.situacao === 'PARCIAL', 'conta fica PARCIAL depois de pagar 300 de 1000', r1.conta.situacao);
  verifica(igual(r1.conta.valorPago, 300), 'valor pago registrado = 300', r1.conta.valorPago);
  verifica(igual(r1.movimento.valor, 300), 'o movimento sai com os 300 desta baixa, não com o valor da conta', r1.movimento?.valor);
  verifica(igual(await saldoCaixa(), caixa0 - 300), 'saiu 300 do caixa');
  const totais1 = await adm.get(`/contas-pagar?pesquisa=${encodeURIComponent(`parcial ${SUF}`)}`);
  verifica(igual(totais1.totais.aberto, 700) && igual(totais1.totais.saldoTotal, 700) && igual(totais1.totais.parcial, 700), 'em aberto, saldo e parciais usam o que falta (700), não os 1.000', totais1.totais);
  let d = await adm.get(`/contas-pagar/${conta.id}`);
  verifica(igual(d.saldo, 700), 'detalhe mostra saldo 700 em aberto', d.saldo);
  verifica(d.lancamentos?.length === 1, 'histórico com 1 pagamento', d.lancamentos?.length);

  secao('Segundo pagamento parcial, com juros');
  const r2 = await adm.post(`/contas-pagar/${conta.id}/baixar`, { valor: 210, juros: 10, data: hoje(), contaFinanceiraId: cf.id });
  verifica(r2.conta.situacao === 'PARCIAL', 'continua PARCIAL', r2.conta.situacao);
  d = await adm.get(`/contas-pagar/${conta.id}`);
  verifica(igual(d.saldo, 500), 'juros não abatem o principal: saldo 500', d.saldo);
  verifica(d.lancamentos?.length === 2 && igual(d.lancamentos[1].juros, 10), 'histórico guarda os juros do pagamento', d.lancamentos);

  secao('Não deixa pagar zero, negativo nem mais que o saldo');
  await adm.post(`/contas-pagar/${conta.id}/baixar`, { valor: 0, data: hoje(), contaFinanceiraId: cf.id }, 400);
  await adm.post(`/contas-pagar/${conta.id}/baixar`, { valor: -10, data: hoje(), contaFinanceiraId: cf.id }, 400);
  await adm.post(`/contas-pagar/${conta.id}/baixar`, { valor: 600, data: hoje(), contaFinanceiraId: cf.id }, 422);
  const lista = await adm.get(`/contas-pagar?situacao=PARCIAL&pesquisa=${encodeURIComponent(`parcial ${SUF}`)}`);
  const item = lista.data.find((c: any) => c.id === conta.id);
  verifica(item && igual(item.saldo, 500), 'aparece no filtro "Parciais" com saldo 500', item);

  secao('Estornar só o primeiro pagamento');
  const mov1 = d.lancamentos[0].id;
  const e = await adm.post(`/contas-pagar/${conta.id}/pagamentos/${mov1}/estornar`);
  verifica(e.conta.situacao === 'PARCIAL' && igual(e.conta.valorPago, 210) && igual(e.conta.juros, 10), 'mantém o 2º pagamento (210 c/ 10 de juros)', e.conta);
  d = await adm.get(`/contas-pagar/${conta.id}`);
  verifica(igual(d.saldo, 800) && d.lancamentos.length === 1, 'saldo volta para 800 e o histórico fica com 1 pagamento', d.saldo);
  verifica(igual(await saldoCaixa(), caixa0 - 210), 'os 300 voltaram para o caixa');

  secao('Pagar o restante quita a conta');
  const r3 = await adm.post(`/contas-pagar/${conta.id}/baixar`, { data: hoje(), contaFinanceiraId: cf.id });
  verifica(r3.conta.situacao === 'PAGO' && igual(r3.movimento.valor, 800), 'sem valor informado paga o saldo (800) e fica PAGO', r3.conta);
  verifica(igual(await saldoCaixa(), caixa0 - 1010), 'caixa: saiu 1000 + 10 de juros');

  secao('Estornar um pagamento de conta quitada volta para PARCIAL');
  d = await adm.get(`/contas-pagar/${conta.id}`);
  const ultimo = d.lancamentos[d.lancamentos.length - 1].id;
  const e2 = await adm.post(`/contas-pagar/${conta.id}/pagamentos/${ultimo}/estornar`);
  verifica(e2.conta.situacao === 'PARCIAL' && e2.conta.dataPagamento === null, 'volta para PARCIAL sem data de pagamento', e2.conta);
  await adm.post(`/contas-pagar/${conta.id}/pagamentos/${ultimo}/estornar`, {}, 404);
  const e3 = await adm.post(`/contas-pagar/${conta.id}/estornar`);
  verifica(e3.conta.situacao === 'ABERTO' && igual(e3.conta.valorPago, 0), 'estorno geral zera tudo', e3.conta);
  verifica(igual(await saldoCaixa(), caixa0), 'caixa volta ao saldo inicial');

  secao('Atrasada parcial: o card de atrasadas conta o saldo restante');
  const vencida = await adm.post('/contas-pagar', { descricao: `Vencida parcial ${SUF}`, vencimento: diasAtras(4), valor: 800 }, 201);
  const rv = await adm.post(`/contas-pagar/${vencida.id}/baixar`, { valor: 300, data: hoje(), contaFinanceiraId: cf.id });
  verifica(rv.conta.situacao === 'PARCIAL' && igual(rv.conta.valorPago, 300) && igual(rv.movimento.valor, 300), 'vencida fica PARCIAL com 300 pagos', rv.conta);
  const lv = await adm.get(`/contas-pagar?pesquisa=${encodeURIComponent(`Vencida parcial ${SUF}`)}`);
  verifica(igual(lv.totais.aberto, 500) && igual(lv.totais.atrasado, 500) && igual(lv.totais.parcial, 500), 'em aberto e atrasadas contam 500, não os 800', lv.totais);
  const itemV = lv.data.find((c: any) => c.id === vencida.id);
  verifica(itemV && itemV.situacao === 'PARCIAL' && igual(itemV.saldo, 500) && igual(itemV.valorPago, 300) && igual(itemV.valor, 800), 'a lista traz valor, pago e saldo', itemV);

  secao('Conta a receber: uma baixa, outra, e a última quita');
  const caixaR = await saldoCaixa();
  const cr = await adm.post('/contas-receber', { descricao: `Cliente parcial ${SUF}`, vencimento: diasAtras(2), valor: 1000 }, 201);
  const rr1 = await adm.post(`/contas-receber/${cr.id}/baixar`, { valor: 400, data: hoje(), contaFinanceiraId: cf.id });
  verifica(rr1.conta.situacao === 'PARCIAL' && igual(rr1.conta.valorRecebido, 400), 'receber 400 de 1000 deixa PARCIAL', rr1.conta);
  verifica(igual(rr1.movimento.valor, 400), 'o movimento de entrada é 400', rr1.movimento?.valor);
  verifica(igual(await saldoCaixa(), caixaR + 400), 'entraram 400 no caixa');
  await adm.post(`/contas-receber/${cr.id}/baixar`, { valor: 0, data: hoje(), contaFinanceiraId: cf.id }, 400);
  await adm.post(`/contas-receber/${cr.id}/baixar`, { valor: 700, data: hoje(), contaFinanceiraId: cf.id }, 422);
  const lr = await adm.get(`/contas-receber?situacao=PARCIAL&pesquisa=${encodeURIComponent(`Cliente parcial ${SUF}`)}`);
  const itemR = lr.data.find((c: any) => c.id === cr.id);
  verifica(itemR && igual(itemR.saldo, 600) && igual(itemR.valorRecebido, 400), 'filtro Parciais mostra saldo 600', itemR);
  verifica(igual(lr.totais.aberto, 600) && igual(lr.totais.parcial, 600) && igual(lr.totais.atrasado, 600), 'receber: em aberto, parciais e atrasadas usam os 600', lr.totais);

  const rr2 = await adm.post(`/contas-receber/${cr.id}/baixar`, { valor: 250, data: hoje(), contaFinanceiraId: cf.id });
  verifica(rr2.conta.situacao === 'PARCIAL' && igual(rr2.conta.valorRecebido, 650), 'segunda baixa acumula 650, sem apagar os 400', rr2.conta);
  let dr = await adm.get(`/contas-receber/${cr.id}`);
  const partes = (dr.lancamentos ?? []).map((m: any) => m.valor).sort((a: number, b: number) => a - b);
  verifica(dr.lancamentos?.length === 2 && igual(partes[0], 250) && igual(partes[1], 400) && igual(dr.saldo, 350), 'histórico guarda as duas partes (250 e 400) e o saldo 350', dr.lancamentos);

  const rr3 = await adm.post(`/contas-receber/${cr.id}/baixar`, { data: hoje(), contaFinanceiraId: cf.id });
  verifica(rr3.conta.situacao === 'RECEBIDO' && igual(rr3.movimento.valor, 350), 'sem valor informado recebe o saldo (350) e fica RECEBIDO', rr3.conta);
  dr = await adm.get(`/contas-receber/${cr.id}`);
  verifica(igual(dr.saldo, 0) && dr.lancamentos.length === 3, 'conta quitada com 3 recebimentos e saldo zero', dr);
  const fora = await adm.get(`/contas-receber?situacao=PARCIAL&pesquisa=${encodeURIComponent(`Cliente parcial ${SUF}`)}`);
  verifica(!fora.data.some((c: any) => c.id === cr.id), 'quitada sai do filtro Parciais');
  verifica(igual(await saldoCaixa(), caixaR + 1000), 'o caixa recebeu os 1.000 em três entradas');

  encerrar('Baixa parcial de contas a pagar e a receber');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
