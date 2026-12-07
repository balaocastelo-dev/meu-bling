/**
 * Bloqueio de 60 min depois do 656 (consumo indevido) e o caso da NF 2303 (desconto global → 537 → vários cliques → 656).
 *   npx tsx testes/nfe-bloqueio-656.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calcularBloqueio, mensagemBloqueio, MINUTOS_BLOQUEIO_656 } from '../src/integracoes/fiscal/bloqueio-656.js';
import { montarXmlNfe } from '../src/integracoes/fiscal/xml.js';
import { validarXsdNfe } from '../src/integracoes/fiscal/xsd-nfe.js';

let falhas = 0;
function verifica(cond: unknown, msg: string, veio?: unknown) {
  if (cond) return console.log('  ✔ ' + msg);
  falhas++;
  console.log('  ✖ ' + msg + (veio === undefined ? '' : ` — veio: ${typeof veio === 'string' ? veio : JSON.stringify(veio)}`));
}

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const assinatura = fs.readFileSync(path.join(AQUI, 'fixtures', 'assinatura-exemplo.xml'), 'utf8');

async function main() {
  console.log('Bloqueio do 656');
  const t0 = new Date('2026-12-07T18:24:10.000Z');
  verifica(!calcularBloqueio(null).bloqueado, 'sem 656 recente: liberado');
  const b1 = calcularBloqueio({ data: t0, notaId: 8 }, new Date(t0.getTime() + 5 * 60_000));
  verifica(b1.bloqueado && b1.segundosRestantes === (MINUTOS_BLOQUEIO_656 - 5) * 60, '5 min depois do 656: bloqueado, faltam 55 min', b1);
  const b2 = calcularBloqueio({ data: t0, notaId: 8 }, new Date(t0.getTime() + 60 * 60_000 + 1000));
  verifica(!b2.bloqueado && b2.segundosRestantes === 0, '60 min depois: liberado');
  verifica(/15:24|16:24|libe|até/.test(mensagemBloqueio(b1)) && mensagemBloqueio(b1).includes('656'), 'mensagem explica o bloqueio e a hora de liberar', mensagemBloqueio(b1));

  console.log('NF 2303: desconto global rateado nos itens (537)');
  const emp = {
    razaoSocial: 'BALAO DA INFORMATICA MORALES LTDA', nomeFantasia: 'Balão da Informática', cnpj: '34397947000108', ie: '122178008119', crt: 1,
    logradouro: 'Av. Anchieta', numero: '789', bairro: 'Cambuí', codigoMunicipio: '3509502', municipio: 'Campinas', uf: 'SP', cep: '13015100', telefone: '1932551661',
  } as any;
  const nota = {
    id: 8, tipo: 1, modelo: 55, serie: 4, numero: 2303, situacao: 'REJEITADA', ambiente: 1,
    dataEmissao: new Date('2026-12-07T18:24:10.359Z'), naturezaOperacao: 'Venda de mercadoria', finalidade: 1, consumidorFinal: 0, indicadorPresenca: 1,
    valorProdutos: 599, valorFrete: 0, valorDesconto: 29.95, valorOutras: 0, valorTotal: 569.05, formaPagamentoFiscal: '03',
    informacoesComplementares: 'Pedido de venda nº 25345', fretePorConta: 9,
    contato: { id: 5003, nome: 'ADP CONSULTORIA, ASSESSORIA E SERVIÇOS LTDA', documento: '05109951000117', ie: '795.265.226.110', ieIsento: false, indicadorIe: 1,
      logradouro: 'Rua Doutor Alves do Banho', numero: '98', bairro: 'São Bernardo', codigoMunicipio: '3509502', municipio: 'Campinas', uf: 'SP', cep: '13030580' },
    venda: { id: 7925, numero: 25345, parcelas: [{ dataVencimento: new Date('2026-12-07T15:00:00.000Z'), valor: 599, formaPagamento: { nome: 'Dinheiro', tipo: 'DINHEIRO', codigoFiscal: '01' } }] },
    itens: [{ numeroItem: 1, produtoId: 7843, codigo: 'MON-21-VGA-HDMI', descricao: 'MONITOR ULTRA HD 21" VGA E HDMI', ncm: '85285200', cest: '2106800', cfop: '5102', unidade: 'UN',
      quantidade: 1, valorUnitario: 599, valorTotal: 599, desconto: 0, origem: 0, csosn: '102', pisCst: '49', cofinsCst: '49', valorTributosAprox: 203.06 }],
  } as any;
  const xml = montarXmlNfe(emp, nota).xml;
  verifica(xml.includes('<vDesc>29.95</vDesc><indTot>1</indTot>'), 'o item leva o desconto de R$ 29,95');
  verifica(xml.includes('<vDesc>29.95</vDesc><vII>') && xml.includes('<vNF>569.05</vNF>'), 'total do desconto = soma dos itens e vNF 569,05');
  verifica(!xml.includes('<cobr>'), 'à vista: sem <cobr>');
  const lote = `<enviNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><idLote>000000000000008</idLote><indSinc>1</indSinc>${xml.replace('</NFe>', `${assinatura}</NFe>`)}</enviNFe>`;
  const r = await validarXsdNfe(lote);
  verifica(!r.indisponivel && r.valid, 'lote da NF 2303 passa no XSD oficial', r.erros);

  if (falhas) {
    console.log(`\n${falhas} falha(s)`);
    process.exit(1);
  }
  console.log('\nTudo certo');
}
main();
