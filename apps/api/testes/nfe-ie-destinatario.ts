/**
 * NF-e 2301 (venda 25340): rejeição 225 por <IE></IE> no destinatário.
 * O cadastro do cliente tinha a IE escrita como texto "Isento".
 * - IE sem dígitos não vai no XML; o indicador do cadastro (2 isento / 9 não contribuinte) decide.
 * - Conferência prévia do schema aponta o campo antes de mandar para a SEFAZ.
 *   npx tsx testes/nfe-ie-destinatario.ts
 */
import { ieDestinatario, montarXmlNfe } from '../src/integracoes/fiscal/xml.js';
import { conferirSchemaNfe } from '../src/integracoes/fiscal/schema-previo.js';
import { normalizarNomeProduto } from '../src/modules/comum/nfe-checagem.js';

let falhas = 0;
function verifica(cond: unknown, msg: string, veio?: unknown) {
  if (cond) return console.log('  ✔ ' + msg);
  falhas++;
  console.log('  ✖ ' + msg + (veio === undefined ? '' : ` — veio: ${typeof veio === 'string' ? veio : JSON.stringify(veio)}`));
}

const emp = {
  razaoSocial: 'BALAO DA INFORMATICA MORALES LTDA', nomeFantasia: 'Balão da Informática', cnpj: '34397947000108', ie: '122178008119', crt: 1,
  logradouro: 'Av. Anchieta', numero: '789', bairro: 'Cambuí', codigoMunicipio: '3509502', municipio: 'Campinas', uf: 'SP', cep: '13015100', telefone: '1932551661',
  cfopPadraoDentroUf: '5102', cfopPadraoForaUf: '6102', csosnPadrao: '102',
} as any;

function notaCom(contato: Record<string, unknown>) {
  return {
    id: 6, tipo: 1, modelo: 55, serie: 4, numero: 2301, situacao: 'REJEITADA', ambiente: 1,
    dataEmissao: new Date('2026-12-07T14:53:20.683Z'), naturezaOperacao: 'Venda de mercadoria', finalidade: 1, consumidorFinal: 1, indicadorPresenca: 1,
    valorProdutos: 3185.98, valorFrete: 0, valorDesconto: 0, valorOutras: 0, valorTotal: 3185.98, formaPagamentoFiscal: '01',
    informacoesComplementares: 'Pedido de venda nº 25340', fretePorConta: 9,
    contato: {
      id: 4996, nome: 'Associação dos Proprietários do Residencial Luiza', documento: '48988093000130',
      logradouro: 'Avenida dos Pioneiros', numero: '320', bairro: 'Santa Terezinha', codigoMunicipio: '3536505', municipio: 'Paulínia', uf: 'SP', cep: '13140798',
      celular: '19971232564', email: 'resluizaadmin@gmail.com', ...contato,
    },
    venda: { id: 7916, numero: 25340, parcelas: [{ dataVencimento: new Date('2026-12-07T15:00:00.000Z'), valor: 3185.98, formaPagamento: { nome: 'Dinheiro', tipo: 'DINHEIRO', codigoFiscal: '01' } }] },
    itens: [{
      numeroItem: 1, produtoId: 7842, codigo: '7842', descricao: 'Computador Completo TOB Intel Core i5 4ªGeração Memória 16GB SSD 480GB Teclado Mouse Win10 Trial, Monitor 19"',
      ncm: '84715010', cfop: '5102', unidade: 'UN', quantidade: 1, valorUnitario: 3185.98, valorTotal: 3185.98, desconto: 0, origem: 0, csosn: '102', pisCst: '49', cofinsCst: '49',
    }],
  } as any;
}

console.log('IE do destinatário');
verifica(JSON.stringify(ieDestinatario({ ie: 'Isento', ieIsento: false, indicadorIe: 1 }, '48988093000130')) === JSON.stringify({ indIEDest: 9, ie: '' }), 'IE escrita "Isento" com indicador 1 → não contribuinte, sem IE');
verifica(ieDestinatario({ ie: 'ISENTO', ieIsento: true, indicadorIe: 2 }, '48988093000130').indIEDest === 9, 'sem IE numérica, mesmo marcado isento → 9 (regra do Thiago)');
verifica(ieDestinatario({ ie: null, indicadorIe: 9 }, '48988093000130').indIEDest === 9, 'sem IE, não contribuinte → 9');
verifica(JSON.stringify(ieDestinatario({ ie: '122.225.743.110', indicadorIe: 1 }, '51876357000179')) === JSON.stringify({ indIEDest: 1, ie: '122225743110' }), 'IE numérica (com pontos) → contribuinte com IE');
verifica(ieDestinatario({ ie: '123456', indicadorIe: 1 }, '12345678909').indIEDest === 9, 'pessoa física → 9');

console.log('XML da NF 2301');
const antigo = montarXmlNfe(emp, notaCom({ ie: 'Isento', ieIsento: false, indicadorIe: 1 })).xml;
verifica(!/<IE\s*\/>|<IE><\/IE>/.test(antigo), 'cadastro com IE "Isento" não gera mais <IE></IE>', antigo.match(/<indIEDest>\d<\/indIEDest>(<IE[^>]*>[^<]*(<\/IE>)?)?/)?.[0]);
verifica(antigo.includes('<indIEDest>9</indIEDest>'), 'sai como não contribuinte (9)');
const atual = montarXmlNfe(emp, notaCom({ ie: null, ieIsento: false, indicadorIe: 9 })).xml;
verifica(atual.includes('<indIEDest>9</indIEDest>') && !/<dest>[\s\S]*<IE[ >\/]/.test(atual), 'cadastro corrigido: indIEDest 9 sem IE');
verifica(atual.includes('<tPag>01</tPag>'), 'pagamento dinheiro (tPag 01)');
verifica(atual.includes('Monitor 19&quot;'), 'aspas da descrição escapadas');

console.log('Conferência prévia do schema');
verifica(conferirSchemaNfe(atual).length === 0, 'XML novo sem problemas', conferirSchemaNfe(atual));
const quebrado = atual.replace('<indIEDest>9</indIEDest>', '<indIEDest>1</indIEDest><IE></IE>');
const probs = conferirSchemaNfe(quebrado);
verifica(probs.some((p) => p.campo === 'IE do destinatário'), 'XML antigo (IE vazia) é apontado como "IE do destinatário"', probs);

console.log('Linha livre x produto cadastrado');
verifica(
  normalizarNomeProduto('Computador Completo TOB Intel Core i5 4ªGeração Memória 16GB SSD 480GB Teclado Mouse Win10 Trial, Monitor 19”') ===
    normalizarNomeProduto('computador completo tob intel core i5 4ªgeração memória 16gb ssd 480gb teclado mouse win10 trial, monitor 19"'),
  'nome igual ignorando acento, maiúscula e tipo de aspas',
);

if (falhas) {
  console.log(`\n${falhas} falha(s)`);
  process.exit(1);
}
console.log('\nTudo certo');
