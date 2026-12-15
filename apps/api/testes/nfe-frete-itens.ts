/**
 * Frete e outras despesas da nota são rateados nos itens (vFrete/vOutro por item).
 * Sem isso a SEFAZ rejeita: cStat 535 "Total do Frete difere do somatório dos itens"
 * (caso venda 25423 / NF-e 2315: item R$ 265 + frete R$ 25 = R$ 290).
 */
import { montarXmlNfe, rateioNosItens, type NotaCompleta } from '../src/integracoes/fiscal/xml.js';

let falhas = 0;
function verifica(cond: unknown, msg: string, veio?: unknown) {
  if (cond) { console.log('  ✔ ' + msg); return; }
  falhas++;
  console.log('  ✖ ' + msg + (veio === undefined ? '' : ` — veio: ${JSON.stringify(veio)}`));
}

const emp = {
  razaoSocial: 'BALAO DA INFORMATICA MORALES LTDA', nomeFantasia: 'Balão da Informática',
  cnpj: '34397947000108', ie: '122178008119', crt: 1, logradouro: 'Av. Anchieta', numero: '789',
  bairro: 'Cambuí', codigoMunicipio: '3509502', municipio: 'Campinas', uf: 'SP', cep: '13015100',
  telefone: '1932551661', cfopPadraoDentroUf: '5102', cfopPadraoForaUf: '6102', csosnPadrao: '102', logoPath: null,
} as any;

const contato = {
  id: 2552, nome: 'igreja adventista do setimo dia', documento: '00000000000100', ie: null,
  logradouro: 'Rua Teste', numero: '1', bairro: 'Centro', codigoMunicipio: '3509502',
  municipio: 'Campinas', uf: 'SP', cep: '13010000',
} as any;

function item(n: number, valor: number) {
  return {
    numeroItem: n, codigo: String(n), descricao: 'Item ' + n, ncm: '32151100', cfop: '5102',
    unidade: 'UN', quantidade: 1, valorUnitario: valor, valorTotal: valor, desconto: 0,
    origem: 0, csosn: '102', icmsBase: 0, icmsValor: 0, pisCst: '49', cofinsCst: '49',
  };
}

function nota(extra: Record<string, unknown> = {}): NotaCompleta {
  return {
    id: 20, tipo: 1, modelo: 55, serie: 4, numero: 2315, situacao: 'REJEITADA', ambiente: 1,
    dataEmissao: new Date('2026-12-15T18:00:00.000Z'), naturezaOperacao: 'Venda de mercadoria',
    finalidade: 1, consumidorFinal: 1, indicadorPresenca: 1, valorProdutos: 265, valorFrete: 25,
    valorDesconto: 0, valorOutras: 0, valorIcms: 0, valorTotal: 290, formaPagamentoFiscal: '17',
    informacoesComplementares: null, fretePorConta: 9, contato,
    venda: { id: 8038, numero: 25423, parcelas: [] }, itens: [item(1, 265)], ...extra,
  } as unknown as NotaCompleta;
}

function tags(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => m[1]);
}

console.log('Caso venda 25423: 1 item + frete');
const xml1 = montarXmlNfe(emp, nota()).xml;
const det1 = xml1.slice(xml1.indexOf('<det '), xml1.indexOf('<total>'));
verifica(tags(det1, 'vFrete').join() === '25.00', 'vFrete do item = 25,00', tags(det1, 'vFrete'));
verifica(xml1.includes('<vNF>290.00</vNF>'), 'vNF 290,00');

console.log('Rateio proporcional com centavos no último item');
const partes = rateioNosItens([{ valorTotal: 100 }, { valorTotal: 50 }, { valorTotal: 25 }], 10);
verifica(Math.round(partes.reduce((s, v) => s + v, 0) * 100) === 1000, 'soma do rateio = 10,00', partes);
verifica(partes[0] === 5.71 && partes[1] === 2.86 && partes[2] === 1.43, 'rateio 5,71/2,86/1,43', partes);

console.log('Vários itens com frete e outras despesas');
const xml2 = montarXmlNfe(emp, nota({
  valorProdutos: 175, valorFrete: 10, valorOutras: 3.5, valorTotal: 188.5,
  itens: [item(1, 100), item(2, 50), item(3, 25)],
})).xml;
const det2 = xml2.slice(xml2.indexOf('<det '), xml2.indexOf('<total>'));
const somaFrete = tags(det2, 'vFrete').map(Number).reduce((s, v) => s + v, 0);
const somaOutras = tags(det2, 'vOutro').map(Number).reduce((s, v) => s + v, 0);
verifica(Math.round(somaFrete * 100) === 1000, 'soma vFrete itens = 10,00', somaFrete);
verifica(Math.round(somaOutras * 100) === 350, 'soma vOutro itens = 3,50', somaOutras);
verifica(xml2.includes('<vNF>188.50</vNF>'), 'vNF 188,50');

console.log('Sem frete não sai vFrete no item');
const xml3 = montarXmlNfe(emp, nota({ valorFrete: 0, valorTotal: 265 })).xml;
const det3 = xml3.slice(xml3.indexOf('<det '), xml3.indexOf('<total>'));
verifica(!det3.includes('<vFrete>'), 'item sem vFrete');

if (falhas) { console.log(`\n${falhas} falha(s)`); process.exit(1); }
console.log('\nTodos os testes passaram');
