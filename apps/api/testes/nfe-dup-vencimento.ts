/**
 * Duplicatas da NF-e saem das parcelas da venda (vencimento e valor).
 * Se todas vencem no dia da emissão ou antes, é à vista: indPag=0 e sem <cobr>.
 * Desconto global é rateado nos itens, com os centavos que sobram no último.
 */
import zlib from 'node:zlib';
import { descontosDosItens, montarXmlNfe, type NotaCompleta } from '../src/integracoes/fiscal/xml.js';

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
  cfopPadraoDentroUf: '5102',
  cfopPadraoForaUf: '6102',
  csosnPadrao: '102',
  logoPath: null,
} as any;

const contato = {
  id: 4712,
  nome: 'Centro de Orientacao Ao Adolescente de Campinas',
  documento: '51876357000179',
  ie: '122225743110',
  logradouro: 'R da Abolicao',
  numero: '92/96',
  bairro: 'Ponte Preta',
  codigoMunicipio: '3509502',
  municipio: 'Campinas',
  uf: 'SP',
  cep: '13041445',
} as any;

function item(n: number, valor: number, desconto = 0) {
  return {
    numeroItem: n,
    codigo: String(n),
    descricao: 'Item ' + n,
    ncm: '84713019',
    cfop: '5102',
    unidade: 'UN',
    quantidade: 1,
    valorUnitario: valor,
    valorTotal: valor,
    desconto,
    origem: 0,
    csosn: '102',
    icmsBase: 0,
    icmsValor: 0,
    pisCst: '49',
    cofinsCst: '49',
  };
}

function nota(extra: Record<string, unknown> = {}): NotaCompleta {
  return {
    id: 4,
    tipo: 1,
    modelo: 55,
    serie: 4,
    numero: 2299,
    situacao: 'REJEITADA',
    ambiente: 1,
    dataEmissao: new Date('2026-12-04T17:53:21.631Z'),
    naturezaOperacao: 'Venda de mercadoria',
    finalidade: 1,
    consumidorFinal: 1,
    indicadorPresenca: 1,
    valorProdutos: 41879.44,
    valorFrete: 0,
    valorDesconto: 736.44,
    valorOutras: 0,
    valorIcms: 0,
    valorTotal: 41143,
    formaPagamentoFiscal: '15',
    informacoesComplementares: 'Termo de fomento n. 142/2026* | Pedido de venda nº 25322',
    fretePorConta: 9,
    contato,
    venda: { id: 7890, numero: 25322, parcelas: [] },
    itens: [item(1, 41879.44)],
    ...extra,
  } as unknown as NotaCompleta;
}

function tags(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => m[1]);
}

async function main() {
  console.log('Boleto com vencimento depois da emissão (caso COMEC)');
  const comec = montarXmlNfe(emp, nota({
    venda: {
      id: 7890,
      numero: 25322,
      parcelas: [{ dataVencimento: new Date('2026-12-09T15:00:00.000Z'), valor: 41143, formaPagamento: { nome: 'Boleto', tipo: 'BOLETO', codigoFiscal: '15' } }],
    },
    itens: [
      item(1, 19996, 351.62),
      item(2, 11288.44, 198.5),
      item(3, 3499, 61.53),
      item(4, 3999, 70.32),
      item(5, 599, 10.53),
      item(6, 899, 15.81),
      item(7, 1599, 28.13),
    ],
  })).xml;
  verifica(comec.includes('<indPag>1</indPag>'), 'indPag 1 quando a parcela vence depois da emissão');
  verifica(comec.includes('<tPag>15</tPag>'), 'tPag 15 boleto');
  verifica(comec.includes('<dup><nDup>001</nDup><dVenc>2026-12-09</dVenc><vDup>41143.00</vDup></dup>'), 'dup 001 com vencimento e valor da parcela', tags(comec, 'dVenc'));
  verifica((comec.match(/<dup>/g) || []).length === 1, 'uma duplicata para uma parcela');
  const detXml = comec.slice(comec.indexOf('<det '), comec.indexOf('<total>'));
  const itensDesc = tags(detXml, 'vDesc').map(Number);
  const soma = Math.round(itensDesc.reduce((s, v) => s + v, 0) * 100) / 100;
  const totalDesc = Number(tags(comec.slice(comec.indexOf('<total>'), comec.indexOf('</total>')), 'vDesc')[0]);
  verifica(soma === 736.44, 'soma dos vDesc dos itens = 736,44', soma);
  verifica(totalDesc === 736.44, 'vDesc do total = 736,44', totalDesc);
  verifica(comec.includes('<vNF>41143.00</vNF>'), 'vNF 41143,00');
  verifica(comec.includes('Termo de fomento n. 142/2026*'), 'infCpl com o termo de fomento');

  console.log('Várias parcelas em ordem de vencimento');
  const varias = montarXmlNfe(emp, nota({
    valorDesconto: 0,
    itens: [item(1, 300)],
    venda: {
      id: 1,
      numero: 1,
      parcelas: [
        { dataVencimento: new Date('2027-02-10T15:00:00.000Z'), valor: 100 },
        { dataVencimento: new Date('2026-12-10T15:00:00.000Z'), valor: 100 },
        { dataVencimento: new Date('2027-01-10T15:00:00.000Z'), valor: 100 },
      ],
    },
  })).xml;
  const dups = [...varias.matchAll(/<dup><nDup>(\d+)<\/nDup><dVenc>([^<]+)<\/dVenc><vDup>([^<]+)<\/vDup><\/dup>/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
  verifica(dups.join(' | ') === '001 2026-12-10 100.00 | 002 2027-01-10 100.00 | 003 2027-02-10 100.00', 'uma dup por parcela, nDup 001… em ordem de vencimento', dups.join(' | '));

  console.log('Parcelas no dia da emissão ou antes: à vista');
  const mesmoDia = montarXmlNfe(emp, nota({
    valorDesconto: 0,
    itens: [item(1, 100)],
    venda: {
      id: 1,
      numero: 1,
      parcelas: [
        { dataVencimento: new Date('2026-12-04T15:00:00.000Z'), valor: 50 },
        { dataVencimento: new Date('2026-12-01T15:00:00.000Z'), valor: 50 },
      ],
    },
  })).xml;
  verifica(!mesmoDia.includes('<cobr>'), 'sem <cobr> quando todas as parcelas vencem no dia da emissão ou antes');
  verifica(mesmoDia.includes('<indPag>0</indPag>'), 'indPag 0 à vista');

  console.log('Rateio do desconto global');
  const rateio = descontosDosItens(
    [{ valorTotal: 100 }, { valorTotal: 100 }, { valorTotal: 100 }],
    10,
  );
  const somaRateio = Math.round(rateio.reduce((s, v) => s + v, 0) * 100);
  verifica(somaRateio === 1000, 'rateio soma o desconto global', rateio);
  verifica(rateio[2] >= rateio[0], 'centavos que sobram ficam no último item', rateio);

  const jaRateado = descontosDosItens(
    [{ valorTotal: 19996, desconto: 351.62 }, { valorTotal: 10, desconto: 384.82 }],
    736.44,
  );
  verifica(jaRateado[0] === 351.62 && jaRateado[1] === 384.82, 'não rateia de novo se os itens já têm o desconto', jaRateado);

  const xmlGlobal = montarXmlNfe(emp, nota({
    valorDesconto: 10,
    itens: [item(1, 100), item(2, 100), item(3, 100)],
    venda: { id: 1, numero: 1, parcelas: [] },
  })).xml;
  const vds = tags(xmlGlobal, 'vDesc').map(Number);
  const somaItens = Math.round(vds.slice(0, -1).reduce((s, v) => s + v, 0) * 100) / 100;
  verifica(somaItens === 10, 'XML: desconto global aparece nos itens e soma 10,00', vds);
  verifica(vds[vds.length - 1] === 10, 'XML: vDesc total = 10,00', vds[vds.length - 1]);

  await testesInfCpl();

  if (falhas) {
    console.log(`\n${falhas} falha(s)`);
    process.exit(1);
  }
  console.log('\nNF-e duplicatas e rateio ok');
}

main();


/** Lê o texto do PDF gerado pelo PDFKit (strings hex nos streams Flate), sem depender do pdftotext. */
function textoDoPdf(pdf: Buffer): string {
  const partes: string[] = [];
  let idx = 0;
  while (true) {
    const i = pdf.indexOf('stream', idx);
    if (i < 0) break;
    const j = pdf.indexOf('endstream', i);
    if (j < 0) break;
    let data = pdf.subarray(i + 6, j);
    if (data[0] === 0x0d && data[1] === 0x0a) data = data.subarray(2);
    else if (data[0] === 0x0a) data = data.subarray(1);
    try {
      const dec = zlib.inflateSync(data).toString('latin1');
      for (const m of dec.matchAll(/<([0-9A-Fa-f]+)>/g)) {
        if (m[1].length % 2 === 0) partes.push(Buffer.from(m[1], 'hex').toString('latin1'));
      }
    } catch {
      /* stream que não é conteúdo de texto */
    }
    idx = j + 9;
  }
  return partes.join('');
}

async function testesInfCpl() {
  const { INF_CPL_PADRAO, montarInfCpl } = await import('../src/integracoes/fiscal/xml.js');
  const { gerarDanfe } = await import('../src/integracoes/fiscal/danfe.js');
  console.log('Texto padrão no fim do infCpl');
  const xml = montarXmlNfe(emp, nota({
    venda: {
      id: 7890,
      numero: 25322,
      parcelas: [{ dataVencimento: new Date('2026-12-09T15:00:00.000Z'), valor: 41143 }],
    },
  })).xml;
  const inf = (xml.match(/<infCpl>([\s\S]*?)<\/infCpl>/) || [])[1] || '';
  const esperado = 'Termo de fomento n. 142/2026* | Pedido de venda nº 25322 | ' + INF_CPL_PADRAO;
  verifica(inf === esperado, 'infCpl = observação da nota + texto padrão', inf);
  verifica(!inf.includes('\n') && !inf.includes('\r'), 'infCpl sem quebra de linha');
  verifica(inf.length <= 5000, 'infCpl dentro de 5000 caracteres', inf.length);

  const semObs = montarInfCpl('', undefined);
  verifica(semObs === INF_CPL_PADRAO, 'sem observação, sai só o texto padrão');
  const desligado = montarInfCpl('Termo de fomento n. 142/2026*', '');
  verifica(desligado === 'Termo de fomento n. 142/2026*', 'configuração vazia não acrescenta o texto padrão', desligado);
  const custom = montarInfCpl('Obs', 'Texto configurado');
  verifica(custom === 'Obs | Texto configurado', 'usa o texto da configuração', custom);
  const repetido = montarInfCpl('Obs | ' + INF_CPL_PADRAO, undefined);
  verifica(repetido === 'Obs | ' + INF_CPL_PADRAO, 'não duplica o texto padrão', repetido);
  const quebra = montarInfCpl('Linha 1\nLinha 2', undefined);
  verifica(!quebra.includes('\n') && quebra.startsWith('Linha 1 Linha 2 | '), 'quebra de linha vira espaço', quebra);

  console.log('DANFE com o texto padrão');
  const itens = [
    item(1, 19996, 351.62),
    item(2, 11288.44, 198.5),
    item(3, 3499, 61.53),
    item(4, 3999, 70.32),
    item(5, 599, 10.53),
    item(6, 899, 15.81),
    item(7, 1599, 28.13),
  ];
  const pdf = await gerarDanfe(emp, nota({
    situacao: 'AUTORIZADA',
    chave: '35261234397947000108550040000022991054350398',
    protocolo: '135265326294107',
    itens,
    venda: { id: 7890, numero: 25322, parcelas: [{ dataVencimento: new Date('2026-12-09T15:00:00.000Z'), valor: 41143 }] },
  } as any));
  const textoPdf = pdf.toString('latin1');
  const paginas = (() => {
    const m = textoPdf.match(/\/Type\s*\/Pages[^>]*\/Count\s+(\d+)/);
    if (m) return Number(m[1]);
    return (textoPdf.match(/\/Type\s*\/Page[^s]/g) || []).length;
  })();
  verifica(paginas === 1, 'DANFE da nota COMEC com 7 itens e texto padrão cabe em 1 folha A4', paginas);
  const plano = textoDoPdf(pdf);
  verifica(plano.includes('Termo de fomento n. 142/2026*'), 'DANFE mostra a observação da nota');
  verifica(plano.includes('Mercado Envios'), 'DANFE mostra o fim do texto padrão', plano.slice(-400));
  verifica(plano.includes('maior REDE de lojas'), 'DANFE mostra o começo do texto padrão');
}
