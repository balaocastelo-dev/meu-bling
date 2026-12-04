/**
 * NF-e à vista não pode levar <cobr> (rejeição 853).
 * tPag 99 exige <xPag>.
 * DANFE A4 de uma nota com poucos itens cabe em 1 folha, com margem de ~4 mm.
 */
import { montarXmlNfe, type NotaCompleta } from '../src/integracoes/fiscal/xml.js';
import { gerarDanfe } from '../src/integracoes/fiscal/danfe.js';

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

const emp = {
  razaoSocial: 'BALAO DA INFORMATICA MORALES LTDA',
  nomeFantasia: 'Balão da Informática',
  cnpj: '34397947000108',
  ie: '122178008119',
  crt: 1,
  logradouro: 'Av. Anchieta',
  numero: '789',
  bairro: 'Cambuí',
  codigoMunicipio: '3509502',
  municipio: 'Campinas',
  uf: 'SP',
  cep: '13015100',
  telefone: '1932551661',
  email: 'loja@example.com',
  cfopPadraoDentroUf: '5102',
  cfopPadraoForaUf: '6102',
  csosnPadrao: '102',
  logoPath: null,
} as any;

const contato = {
  nome: 'Anderson de Jesus Pereira',
  documento: '06320734540',
  logradouro: 'Rua Culto à Ciência',
  numero: '32',
  bairro: 'Botafogo',
  codigoMunicipio: '3509502',
  municipio: 'Campinas',
  uf: 'SP',
  cep: '13020060',
} as any;

function notaBase(extra: Partial<NotaCompleta> & Record<string, unknown> = {}): NotaCompleta {
  return {
    id: 3,
    tipo: 1,
    modelo: 55,
    serie: 4,
    numero: 2298,
    situacao: 'REJEITADA',
    ambiente: 1,
    dataEmissao: new Date('2026-12-04T17:17:59.498Z'),
    naturezaOperacao: 'Venda de mercadoria',
    finalidade: 1,
    consumidorFinal: 1,
    indicadorPresenca: 1,
    valorProdutos: 1230,
    valorFrete: 0,
    valorDesconto: 0,
    valorOutras: 0,
    valorIcms: 0,
    valorTotal: 1230,
    formaPagamentoFiscal: '99',
    informacoesComplementares: 'FAPESP, nº 2026/00783-5 | Pedido de venda nº 25268',
    fretePorConta: 9,
    contato,
    venda: {
      id: 7809,
      numero: 25268,
      parcelas: [{ formaPagamento: { nome: 'Link de pagamento (Mercado Pago)', tipo: 'CARTAO_CREDITO', codigoFiscal: '99' } }],
    },
    itens: [
      {
        numeroItem: 1,
        codigo: '7810',
        descricao: 'Memória RAM DDR4 16GB 3200MHz',
        ncm: '84733042',
        cfop: '5102',
        unidade: 'UN',
        quantidade: 1,
        valorUnitario: 1030,
        valorTotal: 1030,
        desconto: 0,
        origem: 0,
        csosn: '102',
        icmsBase: 0,
        icmsValor: 0,
        pisCst: '49',
        cofinsCst: '49',
      },
      {
        numeroItem: 2,
        codigo: '7811',
        descricao: 'Hub Usb C 7 Portas Em 1 Anker',
        ncm: '84718000',
        cfop: '5102',
        unidade: 'UN',
        quantidade: 1,
        valorUnitario: 200,
        valorTotal: 200,
        desconto: 0,
        origem: 0,
        csosn: '102',
        icmsBase: 0,
        icmsValor: 0,
        pisCst: '49',
        cofinsCst: '49',
      },
    ],
    ...extra,
  } as unknown as NotaCompleta;
}

function paginasPdf(buf: Buffer): number {
  const texto = buf.toString('latin1');
  const m = texto.match(/\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/);
  if (m) return Number(m[1]);
  return (texto.match(/\/Type\s*\/Page[^s]/g) || []).length;
}

async function main() {
  console.log('Pagamento à vista (tPag 99)');
  const avista = montarXmlNfe(emp, notaBase()).xml;
  verifica(!avista.includes('<cobr>'), 'à vista não inclui bloco <cobr>');
  verifica(avista.includes('<indPag>0</indPag>'), 'indPag 0 à vista');
  verifica(avista.includes('<tPag>99</tPag>'), 'tPag 99');
  verifica(avista.includes('<xPag>Link de pagamento Mercado Pago</xPag>'), 'xPag descreve o link do Mercado Pago');
  verifica(avista.includes('<infCpl>FAPESP, nº 2026/00783-5 | Pedido de venda nº 25268 | Balão da Informática'), 'observação FAPESP permanece e o texto padrão vem depois');

  console.log('Pagamento a prazo (boleto tPag 15)');
  const prazo = montarXmlNfe(emp, notaBase({
    formaPagamentoFiscal: '15',
    venda: { id: 7809, numero: 25268, parcelas: [{ dataVencimento: new Date('2026-12-09T15:00:00.000Z'), valor: 1230 }] },
  })).xml;
  verifica(prazo.includes('<cobr>'), 'a prazo inclui bloco <cobr>');
  verifica(prazo.includes('<dup>'), 'a prazo inclui duplicata');
  verifica(prazo.includes('<indPag>1</indPag>'), 'indPag 1 a prazo');
  verifica(!prazo.includes('<xPag>'), 'boleto não manda xPag');

  console.log('DANFE A4');
  const pdf = await gerarDanfe(emp, notaBase({ situacao: 'AUTORIZADA', chave: '35261234397947000108550040000022981000022981', protocolo: '135260000000000' } as any));
  const paginas = paginasPdf(pdf);
  verifica(paginas === 1, 'DANFE com 2 itens cabe em 1 folha A4', paginas);
  const media = pdf.toString('latin1').match(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);
  if (media) {
    const w = Number(media[3]);
    const h = Number(media[4]);
    verifica(Math.abs(w - 595.28) < 1 && Math.abs(h - 841.89) < 1, 'página é A4', `${w}x${h}`);
  } else {
    verifica(false, 'MediaBox encontrado');
  }

  if (falhas) {
    console.log(`\n${falhas} falha(s)`);
    process.exit(1);
  }
  console.log('\nNF-e cobrança/pagamento e DANFE ok');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
