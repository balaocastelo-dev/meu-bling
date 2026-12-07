/**
 * Validação do lote da NF-e contra o XSD oficial (PL_009) antes de enviar à SEFAZ.
 * Caso da NF 2301 (venda 25340): <IE></IE> no destinatário → rejeição 225 → várias tentativas → bloqueio 656.
 *   npx tsx testes/nfe-xsd-previo.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const emp = {
  razaoSocial: 'BALAO DA INFORMATICA MORALES LTDA', nomeFantasia: 'Balão da Informática', cnpj: '34397947000108', ie: '122178008119', crt: 1,
  logradouro: 'Av. Anchieta', numero: '789', bairro: 'Cambuí', codigoMunicipio: '3509502', municipio: 'Campinas', uf: 'SP', cep: '13015100', telefone: '1932551661',
} as any;

const nota = {
  id: 6, tipo: 1, modelo: 55, serie: 4, numero: 2301, situacao: 'REJEITADA', ambiente: 1,
  dataEmissao: new Date('2026-12-07T14:53:20.683Z'), naturezaOperacao: 'Venda de mercadoria', finalidade: 1, consumidorFinal: 1, indicadorPresenca: 1,
  valorProdutos: 3185.98, valorFrete: 0, valorDesconto: 0, valorOutras: 0, valorTotal: 3185.98, formaPagamentoFiscal: '01',
  informacoesComplementares: 'Pedido de venda nº 25340', fretePorConta: 9,
  contato: {
    id: 4996, nome: 'Associação dos Proprietários do Residencial Luiza', documento: '48988093000130', ie: 'ISENTO', ieIsento: true, indicadorIe: 1,
    logradouro: 'Avenida dos Pioneiros', numero: '320', bairro: 'Santa Terezinha', codigoMunicipio: '3536505', municipio: 'Paulínia', uf: 'SP', cep: '13140798',
    celular: '19971232564', email: 'resluizaadmin@gmail.com',
  },
  venda: { id: 7916, numero: 25340, parcelas: [{ dataVencimento: new Date('2026-12-07T15:00:00.000Z'), valor: 3185.98, formaPagamento: { nome: 'Dinheiro', tipo: 'DINHEIRO', codigoFiscal: '01' } }] },
  itens: [{
    numeroItem: 1, produtoId: 7842, codigo: '7842', descricao: 'Computador Completo TOB Intel Core i5 4ªGeração Memória 16GB SSD 480GB Teclado Mouse Win10 Trial, Monitor 19"',
    ncm: '84715010', cfop: '5102', unidade: 'UN', quantidade: 1, valorUnitario: 3185.98, valorTotal: 3185.98, desconto: 0, origem: 0, csosn: '102', pisCst: '49', cofinsCst: '49',
  }],
} as any;

function lote(nfe: string) {
  return `<enviNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><idLote>000000000000006</idLote><indSinc>1</indSinc>${nfe.replace('</NFe>', `${assinatura}</NFe>`)}</enviNFe>`;
}

async function main() {
  const xml = montarXmlNfe(emp, nota).xml;
  verifica(xml.includes('<indIEDest>9</indIEDest>') && !/<dest>[\s\S]*<IE[ >/]/.test(xml), 'cliente com IE "ISENTO": sai indIEDest 9 sem IE');

  const ok = await validarXsdNfe(lote(xml));
  verifica(!ok.indisponivel, 'validador XSD carregou', ok.indisponivel);
  verifica(ok.valid, 'lote da NF 2301 passa no XSD oficial', ok.erros);

  const ruim = lote(xml.replace('<indIEDest>9</indIEDest>', '<indIEDest>1</indIEDest><IE></IE>'));
  const r = await validarXsdNfe(ruim);
  verifica(!r.valid && r.erros.some((e) => e.campo === 'IE'), 'lote com <IE></IE> é barrado e o erro aponta a IE', r.erros);

  const semNcm = lote(xml.replace('<NCM>84715010</NCM>', '<NCM></NCM>'));
  const r2 = await validarXsdNfe(semNcm);
  verifica(!r2.valid && r2.erros.some((e) => e.campo === 'NCM'), 'lote com NCM vazio é barrado e o erro aponta o NCM', r2.erros);

  if (falhas) {
    console.log(`\n${falhas} falha(s)`);
    process.exit(1);
  }
  console.log('\nTudo certo');
}
main();
