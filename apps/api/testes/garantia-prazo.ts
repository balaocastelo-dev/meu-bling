/**
 * Prazo de garantia: soma de meses e dias (virada de mês, de ano e ano bissexto)
 * e a regra das vendas antigas, que não têm prazo gravado.
 *   npx tsx testes/garantia-prazo.ts
 */
import { garantiaDoItem, resolverGarantia } from '../src/modules/documentos/classificar.js';
import { dataBr, semPrazoGravado, somarPrazo } from '../src/modules/documentos/prazo.js';

let falhas = 0;

function verifica(cond: unknown, msg: string, veio?: unknown) {
  if (cond) {
    console.log('  ✔ ' + msg);
    return;
  }
  falhas++;
  const extra = veio === undefined ? '' : ` — veio: ${typeof veio === 'string' ? veio : JSON.stringify(veio)}`;
  console.log('  ✖ ' + msg + extra);
}

function iso(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** meio-dia local, para o fuso não mudar o dia */
const em = (ano: number, mes: number, dia: number) => new Date(ano, mes - 1, dia, 12, 0, 0, 0);

console.log('Meses, dias, virada de mês e ano bissexto');
verifica(iso(somarPrazo(em(2026, 11, 21), 3, 'MESES')) === '2027-02-21', '21/11/2026 + 3 meses = 21/02/2027', iso(somarPrazo(em(2026, 11, 21), 3, 'MESES')));
verifica(iso(somarPrazo(em(2026, 11, 21), 12, 'MESES')) === '2027-11-21', '21/11/2026 + 12 meses = 21/11/2027');
verifica(iso(somarPrazo(em(2026, 12, 31), 1, 'MESES')) === '2027-01-31', '31/12/2026 + 1 mês vira o ano e cai em 31/01/2027');
verifica(iso(somarPrazo(em(2026, 1, 31), 1, 'MESES')) === '2026-02-28', '31/01/2026 + 1 mês = 28/02/2026 (não existe dia 31)');
verifica(iso(somarPrazo(em(2024, 1, 31), 1, 'MESES')) === '2024-02-29', '31/01/2024 + 1 mês = 29/02/2024 (ano bissexto)');
verifica(iso(somarPrazo(em(2025, 1, 31), 1, 'MESES')) === '2025-02-28', '31/01/2025 + 1 mês = 28/02/2025 (ano comum)');
verifica(iso(somarPrazo(em(2024, 2, 29), 12, 'MESES')) === '2025-02-28', '29/02/2024 + 12 meses = 28/02/2025');
verifica(iso(somarPrazo(em(2024, 8, 31), 6, 'MESES')) === '2025-02-28', '31/08/2024 + 6 meses = 28/02/2025');
verifica(iso(somarPrazo(em(2024, 2, 28), 1, 'DIAS')) === '2024-02-29', '28/02/2024 + 1 dia = 29/02/2024');
verifica(iso(somarPrazo(em(2024, 2, 29), 1, 'DIAS')) === '2024-03-01', '29/02/2024 + 1 dia = 01/03/2024');
verifica(iso(somarPrazo(em(2025, 2, 28), 1, 'DIAS')) === '2025-03-01', '28/02/2025 + 1 dia = 01/03/2025 (não é bissexto)');
verifica(iso(somarPrazo(em(2026, 12, 31), 45, 'DIAS')) === '2027-02-14', '31/12/2026 + 45 dias atravessa o ano');
verifica(iso(somarPrazo(em(2026, 11, 21), 90, 'DIAS')) === '2027-02-19', '21/11/2026 + 90 dias = 19/02/2027');

console.log('Venda antiga sem prazo salvo');
const vendaAntiga = em(2026, 11, 21);
const itemComum = { garantiaValor: null, garantiaUnidade: null, garantiaMeses: null };
const vendaSemPrazo = { garantiaValor: null, garantiaUnidade: null };
verifica(semPrazoGravado(itemComum, vendaSemPrazo), 'sem valor na venda e no item, é venda antiga');
const legado = resolverGarantia({ dataVenda: vendaAntiga, item: itemComum, venda: vendaSemPrazo, tipo: null, seminovo: false, garantiaDiasCadastro: 90 });
const hoje = garantiaDoItem(vendaAntiga, null, false, 90);
verifica(legado.texto === '3 meses' && legado.texto === hoje.texto, 'item comum continua em 3 meses, como já saía', legado.texto);
verifica(dataBr(legado.validaAte) === '21/02/2027' && dataBr(legado.validaAte) === dataBr(hoje.validaAte), 'a data "até" continua 21/02/2027 (3 meses da venda)', dataBr(legado.validaAte));
verifica(legado.escolhido === false, 'ninguém escolheu: não marca como confirmado');

const notebookAntigo = resolverGarantia({ dataVenda: vendaAntiga, item: itemComum, venda: vendaSemPrazo, tipo: 'NOTEBOOK', seminovo: false, garantiaDiasCadastro: 90 });
verifica(notebookAntigo.texto.startsWith('12 meses') && notebookAntigo.escolhido === false, 'aparelho novo sem prazo gravado continua em 12 meses (regra que já valia)', notebookAntigo.texto);
verifica(dataBr(notebookAntigo.validaAte) === '21/11/2027', '12 meses a partir de 21/11/2026 vai até 21/11/2027');

const seminovo = resolverGarantia({ dataVenda: vendaAntiga, item: itemComum, venda: vendaSemPrazo, tipo: 'IPHONE', seminovo: true, garantiaDiasCadastro: 90 });
verifica(seminovo.texto === '3 meses' && dataBr(seminovo.validaAte) === '21/02/2027', 'seminovo antigo continua em 3 meses');

console.log('Prazo gravado manda no documento');
const doze = resolverGarantia({
  dataVenda: vendaAntiga,
  item: { garantiaValor: 12, garantiaUnidade: 'MESES' },
  venda: { garantiaValor: 3, garantiaUnidade: 'MESES' },
  tipo: null,
  seminovo: false,
  garantiaDiasCadastro: 90,
});
verifica(doze.meses === 12 && doze.escolhido === true && dataBr(doze.validaAte) === '21/11/2027', 'item com 12 meses não herda os 3 meses da venda', dataBr(doze.validaAte));
verifica(!semPrazoGravado({ garantiaValor: 12, garantiaUnidade: 'MESES' }, vendaSemPrazo), 'item com prazo gravado não é venda antiga');

const dias = resolverGarantia({
  dataVenda: vendaAntiga,
  item: { garantiaValor: 45, garantiaUnidade: 'DIAS', garantiaMeses: null },
  venda: vendaSemPrazo,
  tipo: null,
  seminovo: false,
  garantiaDiasCadastro: 90,
});
verifica(dias.texto === '45 dias' && dias.meses === null && dataBr(dias.validaAte) === '05/01/2027', '45 dias a partir de 21/11/2026 vai até 05/01/2027', `${dias.texto} ${dataBr(dias.validaAte)}`);

const geral = resolverGarantia({
  dataVenda: vendaAntiga,
  item: itemComum,
  venda: { garantiaValor: 6, garantiaUnidade: 'MESES' },
  tipo: null,
  seminovo: false,
  garantiaDiasCadastro: 90,
});
verifica(geral.meses === 6 && dataBr(geral.validaAte) === '21/05/2027', 'sem prazo no item, vale o prazo geral da venda (6 meses)', dataBr(geral.validaAte));

const confirmadoAntes = resolverGarantia({
  dataVenda: vendaAntiga,
  item: { garantiaMeses: 6 },
  venda: vendaSemPrazo,
  tipo: 'NOTEBOOK',
  seminovo: false,
  garantiaDiasCadastro: 90,
});
verifica(confirmadoAntes.meses === 6 && confirmadoAntes.escolhido === true, 'garantiaMeses já confirmado (6) continua valendo', confirmadoAntes.meses);

if (falhas) {
  console.log(`\n${falhas} falha(s)`);
  process.exit(1);
}
console.log('\nTudo certo.');
