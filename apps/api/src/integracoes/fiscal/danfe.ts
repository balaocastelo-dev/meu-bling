/**
 * Geração do DANFE (NF-e, A4 retrato) e do DANFE NFC-e (cupom 80mm com QR Code) em PDF.
 *
 * DANFE NF-e redesenhado (18/12/2026, aprovado pelo Thiago): canhoto de recebimento no topo,
 * visual moderno nas cores da loja (vermelho da marca, cabeçalho de tabela escuro, total em faixa rosa),
 * logo no quadro do emitente e versículo bíblico no rodapé (mesma lista dos outros documentos).
 * Sem a foto da fachada (o Thiago pediu para tirar). Continua em 1 folha A4 com margem de ~4 mm
 * quando cabe; com muitos itens segue nas folhas seguintes, repetindo o cabeçalho.
 */
import PDFDocument from 'pdfkit';
import bwipjs from 'bwip-js';
import QRCode from 'qrcode';
import type { Empresa } from '@prisma/client';
import { dataBrasilia, descricaoPagamentoOutros, montarInfCpl, pagamentoAPrazo, parcelasOrdenadas, type NotaCompleta } from './xml.js';
import { formatarChave } from './chave.js';
import { logoParaPdf } from '../../modules/comum/logo.js';
import { nomeArquivoDanfe } from '../../modules/comum/nome-arquivo.js';
import { sortearVersiculo } from '../../modules/documentos/versiculos.js';

const moeda = (v: number) => (v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const docFmt = (d?: string | null) => {
  const s = (d || '').replace(/\D/g, '');
  if (s.length === 14) return s.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
  if (s.length === 11) return s.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  return d || '';
};
const cepFmt = (c?: string | null) => {
  const s = (c || '').replace(/\D/g, '');
  return s.length === 8 ? s.replace(/(\d{5})(\d{3})/, '$1-$2') : c || '';
};
const foneFmt = (f?: string | null) => {
  const s = (f || '').replace(/\D/g, '');
  if (s.length === 11) return s.replace(/(\d{2})(\d{5})(\d{4})/, '($1) $2-$3');
  if (s.length === 10) return s.replace(/(\d{2})(\d{4})(\d{4})/, '($1) $2-$3');
  return f || '';
};
const ieFmt = (ie?: string | null) => {
  const s = (ie || '').replace(/\D/g, '');
  return s.length === 12 ? s.replace(/(\d{3})(\d{3})(\d{3})(\d{3})/, '$1.$2.$3.$4') : ie || '';
};
const TZ = 'America/Sao_Paulo';
const dataFmt = (d?: Date | string | null) => (d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: TZ }) : '');
const horaFmt = (d?: Date | string | null) => (d ? new Date(d).toLocaleTimeString('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) : '');
/** AAAA-MM-DD -> DD/MM/AAAA */
const dataIso = (s: string) => {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[3] + '/' + m[2] + '/' + m[1] : s;
};
const numNota = (n: number) => String(n).padStart(9, '0').replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3');

async function barcode(chave: string): Promise<Buffer> {
  return bwipjs.toBuffer({ bcid: 'code128', text: chave, scale: 3, height: 14, includetext: false });
}

function pdfParaBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

// estilo do DANFE redesenhado (identidade do pedido de venda)
const VERMELHO = '#d71920';
const ESCURO = '#1f1f1f';
const BORDA = '#b9bdc3';
const ROTULO = '#5b6470';
const FUNDO_ROTULO = '#f4f5f7';
const ROSA = '#fdecec';

const FORMAS_PAGAMENTO: Record<string, string> = {
  '01': 'Dinheiro', '02': 'Cheque', '03': 'Cartão de crédito', '04': 'Cartão de débito', '05': 'Crédito loja', '10': 'Vale alimentação',
  '11': 'Vale refeição', '12': 'Vale presente', '13': 'Vale combustível', '15': 'Boleto bancário', '16': 'Depósito bancário', '17': 'PIX',
  '18': 'Transferência bancária', '19': 'Fidelidade', '90': 'Sem pagamento', '99': 'Outros',
};

/** DANFE A4 para NF-e (modelo 55). */
export async function gerarDanfe(emp: Empresa, nota: NotaCompleta): Promise<Buffer> {
  // ~4 mm (4 * 72 / 25.4 ≈ 11.34 pt)
  const margem = 11.34;
  const doc = new PDFDocument({ size: 'A4', margin: margem, bufferPages: true, info: { Title: nomeArquivoDanfe(nota).replace(/\.pdf$/i, '') } });
  const W = 595.28 - 2 * margem; // largura útil
  const x0 = margem;
  let y = margem;
  const dest = nota.contato;
  const cancelada = nota.situacao === 'CANCELADA';
  const homolog = nota.ambiente === 2;
  const saida = nota.dataSaida || nota.dataEmissao;
  // rodapé com o versículo: o conteúdo para antes dele
  const yRod = 841.89 - margem - 16;
  const fundo = yRod - 6;

  /** célula padrão: rótulo pequeno em cima, valor abaixo */
  const cel = (
    x: number, yy: number, w: number, h: number, rotulo: string, valor: string,
    o: { align?: 'left' | 'center' | 'right'; bold?: boolean; size?: number; fill?: string } = {},
  ) => {
    doc.save();
    doc.lineWidth(0.4).rect(x, yy, w, h).fillAndStroke(o.fill || '#ffffff', BORDA);
    doc.restore();
    if (rotulo) doc.font('Helvetica').fontSize(4.8).fillColor(ROTULO).text(rotulo.toUpperCase(), x + 3, yy + 2.2, { width: w - 6, lineBreak: false, ellipsis: true });
    if (valor) {
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size ?? 7.5).fillColor('#111111')
        .text(valor, x + 3, yy + (rotulo ? 9.2 : 3), { width: w - 6, align: o.align || 'left', lineBreak: false, ellipsis: true });
    }
  };

  /** título de seção: barrinha vermelha + texto */
  const secao = (titulo: string) => {
    doc.rect(x0, y + 0.5, 2.5, 7.5).fill(VERMELHO);
    doc.font('Helvetica-Bold').fontSize(6.5).fillColor(ESCURO).text(titulo.toUpperCase(), x0 + 6, y + 1.2, { lineBreak: false, characterSpacing: 0.3 });
    y += 10;
  };

  const logo = await logoParaPdf(emp.logoPath);
  const barras = nota.chave ? await barcode(nota.chave) : null;
  const h = 20;

  // ======================= CANHOTO (recibo de entrega) =======================
  const hCan = 40;
  const wNF = 78;
  const wCan = W - wNF;
  doc.roundedRect(x0, y, W, hCan, 3).lineWidth(0.6).stroke(BORDA);
  doc.font('Helvetica').fontSize(6).fillColor('#111111').text(
    'RECEBEMOS DE ' + (emp.razaoSocial || '') + ' OS PRODUTOS E/OU SERVIÇOS CONSTANTES DA NOTA FISCAL ELETRÔNICA INDICADA AO LADO.',
    x0 + 4, y + 4, { width: wCan - 8, lineBreak: false, ellipsis: true },
  );
  doc.font('Helvetica').fontSize(5.5).fillColor(ROTULO).text(
    'Emissão: ' + dataFmt(nota.dataEmissao) + '    Destinatário: ' + (homolog ? 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' : dest?.nome || '') + '    Valor total: R$ ' + moeda(nota.valorTotal),
    x0 + 4, y + 12.5, { width: wCan - 8, lineBreak: false, ellipsis: true },
  );
  const yCampo = y + 24;
  const wData = 92;
  doc.rect(x0 + 3, yCampo, wData, hCan - 27).lineWidth(0.4).stroke(BORDA);
  doc.rect(x0 + 3 + wData, yCampo, wCan - 6 - wData, hCan - 27).lineWidth(0.4).stroke(BORDA);
  doc.font('Helvetica').fontSize(4.8).fillColor(ROTULO).text('DATA DE RECEBIMENTO', x0 + 6, yCampo + 2, { lineBreak: false });
  doc.font('Helvetica').fontSize(6.5).fillColor('#9ca3af').text('_____ / _____ / __________', x0 + 6, yCampo + 7.5, { lineBreak: false });
  doc.font('Helvetica').fontSize(4.8).fillColor(ROTULO).text('IDENTIFICAÇÃO E ASSINATURA DO RECEBEDOR', x0 + 3 + wData + 3, yCampo + 2, { lineBreak: false });
  doc.moveTo(x0 + wCan, y).lineTo(x0 + wCan, y + hCan).lineWidth(0.6).stroke(BORDA);
  doc.rect(x0 + wCan + 0.3, y + 0.3, wNF - 0.6, hCan - 0.6).fill(FUNDO_ROTULO);
  doc.font('Helvetica-Bold').fontSize(8.5).fillColor(ESCURO).text('NF-e', x0 + wCan, y + 5, { width: wNF, align: 'center', lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(8).text('Nº ' + numNota(nota.numero), x0 + wCan, y + 17, { width: wNF, align: 'center', lineBreak: false });
  doc.font('Helvetica').fontSize(7).text('SÉRIE ' + String(nota.serie).padStart(3, '0'), x0 + wCan, y + 28, { width: wNF, align: 'center', lineBreak: false });
  y += hCan + 3;
  doc.save().dash(2, { space: 2 }).moveTo(x0, y).lineTo(x0 + W, y).lineWidth(0.5).stroke('#9ca3af').restore();
  y += 4;

  // ======================= CABEÇALHO: EMITENTE | DANFE | CHAVE =======================
  const hCab = 86;
  const wEmit = W * 0.4, wDanfe = W * 0.17, wCod = W - wEmit - wDanfe;
  const cabecalho = (folha: string) => {
    doc.lineWidth(0.5);
    doc.rect(x0, y, wEmit, hCab).stroke(BORDA);
    // logo na parte esquerda (branca) do quadro do emitente
    let xE = x0 + 6;
    if (logo) {
      try {
        doc.image(logo, x0 + 6, y + 8, { fit: [92, hCab - 16], valign: 'center' });
        xE = x0 + 102;
      } catch {
        /* logo inválido: segue sem */
      }
    }
    const wE = x0 + wEmit - 5 - xE;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(ESCURO).text(emp.nomeFantasia || emp.razaoSocial, xE, y + 12, { width: wE, align: 'center' });
    if (emp.nomeFantasia && emp.nomeFantasia !== emp.razaoSocial) {
      doc.font('Helvetica').fontSize(5.8).fillColor(ROTULO).text(emp.razaoSocial, xE, doc.y + 1, { width: wE, align: 'center' });
    }
    const contato = [emp.telefone ? 'Fone: ' + foneFmt(emp.telefone) : '', emp.email || ''].filter(Boolean).join('  ');
    doc.font('Helvetica').fontSize(6.3).fillColor('#222222').text(
      [
        [emp.logradouro || '', emp.numero || '', emp.complemento || ''].filter(Boolean).join(', '),
        [emp.bairro || '', (emp.municipio || '') + '/' + (emp.uf || '')].filter(Boolean).join(' - ') + (emp.cep ? ' - CEP ' + cepFmt(emp.cep) : ''),
        contato,
        emp.site || '',
      ].filter(Boolean).join('\n'),
      xE, doc.y + 3, { width: wE, align: 'center', lineGap: 1 },
    );

    const xD = x0 + wEmit;
    doc.rect(xD, y, wDanfe, hCab).stroke(BORDA);
    doc.rect(xD + 0.3, y + 0.3, wDanfe - 0.6, 3).fill(VERMELHO);
    doc.font('Helvetica-Bold').fontSize(15).fillColor(ESCURO).text('DANFE', xD, y + 8, { width: wDanfe, align: 'center', lineBreak: false });
    doc.font('Helvetica').fontSize(5.3).fillColor(ROTULO).text('Documento Auxiliar da\nNota Fiscal Eletrônica', xD + 2, y + 25, { width: wDanfe - 4, align: 'center' });
    doc.font('Helvetica').fontSize(5.6).fillColor('#222222').text('0 - ENTRADA     1 - SAÍDA', xD, y + 41, { width: wDanfe, align: 'center', lineBreak: false });
    // marca o tipo da nota (0 entrada / 1 saída)
    const larguraRotulo = doc.widthOfString('0 - ENTRADA     1 - SAÍDA');
    const inicio = xD + (wDanfe - larguraRotulo) / 2;
    const marca = nota.tipo === 0 ? inicio : inicio + doc.widthOfString('0 - ENTRADA     ');
    doc.roundedRect(marca - 1.5, y + 38.5, doc.widthOfString(nota.tipo === 0 ? '0 - ENTRADA' : '1 - SAÍDA') + 3, 10, 2).lineWidth(0.8).stroke(VERMELHO);
    doc.font('Helvetica-Bold').fontSize(8).fillColor(ESCURO).text('Nº ' + numNota(nota.numero), xD, y + 53, { width: wDanfe, align: 'center', lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(7).text('SÉRIE ' + nota.serie, xD, y + 64, { width: wDanfe, align: 'center', lineBreak: false });
    doc.font('Helvetica').fontSize(6.5).text('FOLHA ' + folha, xD, y + 74, { width: wDanfe, align: 'center', lineBreak: false });

    const xC = xD + wDanfe;
    doc.rect(xC, y, wCod, hCab).stroke(BORDA);
    if (barras && nota.chave) {
      doc.image(barras, xC + 10, y + 6, { width: wCod - 20, height: 34 });
      doc.font('Helvetica').fontSize(4.8).fillColor(ROTULO).text('CHAVE DE ACESSO', xC + 4, y + 44, { width: wCod - 8, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(7.6).fillColor('#111111').text(formatarChave(nota.chave), xC + 4, y + 51, { width: wCod - 8, align: 'center', lineBreak: false });
      doc.moveTo(xC + 4, y + 62).lineTo(xC + wCod - 4, y + 62).lineWidth(0.4).stroke(BORDA);
      doc.font('Helvetica').fontSize(5.2).fillColor(ROTULO).text('Consulta de autenticidade no portal nacional da NF-e\nwww.nfe.fazenda.gov.br/portal ou no site da Sefaz Autorizadora', xC + 4, y + 65.5, { width: wCod - 8, align: 'center' });
    }
    y += hCab + 4;
  };
  cabecalho('1/1');

  // ======================= NATUREZA / PROTOCOLO / IE / CNPJ =======================
  const protocolo = nota.protocolo
    ? nota.protocolo + '  -  ' + dataFmt(nota.dataAutorizacao) + ' ' + horaFmt(nota.dataAutorizacao)
    : nota.situacao === 'PENDENTE' ? 'NÃO TRANSMITIDA' : nota.motivo || '';
  cel(x0, y, W * 0.5, h, 'Natureza da operação', nota.naturezaOperacao || '');
  cel(x0 + W * 0.5, y, W * 0.5, h, 'Protocolo de autorização de uso', protocolo.trim().replace(/-\s*$/, ''), { bold: true });
  y += h;
  cel(x0, y, W / 3, h, 'Inscrição estadual', ieFmt(emp.ie) || 'ISENTO');
  cel(x0 + W / 3, y, W / 3, h, 'Inscrição estadual do subst. tributário', '');
  cel(x0 + (2 * W) / 3, y, W / 3, h, 'CNPJ', docFmt(emp.cnpj));
  y += h + 4;

  // ======================= DESTINATÁRIO =======================
  secao('Destinatário / Remetente');
  cel(x0, y, W * 0.6, h, 'Nome / Razão social', homolog ? 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' : dest?.nome || '', { bold: true });
  cel(x0 + W * 0.6, y, W * 0.25, h, 'CNPJ / CPF', docFmt(dest?.documento));
  cel(x0 + W * 0.85, y, W * 0.15, h, 'Data da emissão', dataFmt(nota.dataEmissao));
  y += h;
  cel(x0, y, W * 0.5, h, 'Endereço', [dest?.logradouro || '', dest?.numero || '', dest?.complemento || ''].filter(Boolean).join(', ').replace(/^, /, ''));
  cel(x0 + W * 0.5, y, W * 0.25, h, 'Bairro / Distrito', dest?.bairro || '');
  cel(x0 + W * 0.75, y, W * 0.1, h, 'CEP', cepFmt(dest?.cep));
  cel(x0 + W * 0.85, y, W * 0.15, h, 'Data da saída/entrada', dataFmt(saida));
  y += h;
  cel(x0, y, W * 0.4, h, 'Município', dest?.municipio || '');
  cel(x0 + W * 0.4, y, W * 0.2, h, 'Fone / Fax', foneFmt(dest?.telefone || dest?.celular));
  cel(x0 + W * 0.6, y, W * 0.08, h, 'UF', dest?.uf || '');
  cel(x0 + W * 0.68, y, W * 0.17, h, 'Inscrição estadual', dest?.ie || '');
  cel(x0 + W * 0.85, y, W * 0.15, h, 'Hora da saída/entrada', horaFmt(saida));
  y += h + 4;

  // ======================= FATURA / DUPLICATAS / PAGAMENTO =======================
  // Mesma regra do XML: duplicatas só quando a venda é a prazo (alguma parcela vence depois do dia da emissão).
  secao('Fatura / Duplicatas / Pagamento');
  const parcelas = parcelasOrdenadas(nota);
  const aPrazo = pagamentoAPrazo(parcelas, dataBrasilia(nota.dataEmissao));
  const tPag = (nota.formaPagamentoFiscal || '99').padStart(2, '0');
  const nomeForma = tPag === '99' ? descricaoPagamentoOutros(nota) : FORMAS_PAGAMENTO[tPag] || 'Forma ' + tPag;
  const partesPag: string[] = [];
  if (aPrazo && parcelas.length) {
    partesPag.push('Fatura nº ' + String(nota.numero).padStart(9, '0') + '  ·  Valor líquido R$ ' + moeda(nota.valorTotal));
    parcelas.forEach((p, i) => partesPag.push('Dup. ' + String(i + 1).padStart(3, '0') + '  venc. ' + dataIso(p.vencimento) + '  R$ ' + moeda(p.valor)));
  }
  partesPag.push(nomeForma + '  ·  R$ ' + moeda(nota.valorTotal) + '  ·  ' + (aPrazo ? 'a prazo' : 'à vista'));
  doc.font('Helvetica').fontSize(7);
  const textoPag = partesPag.join('      |      ');
  const hPag = Math.max(18, Math.ceil(doc.heightOfString(textoPag, { width: W - 6 })) + 11);
  cel(x0, y, W, hPag, '', '');
  doc.font('Helvetica').fontSize(7).fillColor('#111111').text(textoPag, x0 + 3, y + 4, { width: W - 6 });
  y += hPag + 4;

  // ======================= CÁLCULO DO IMPOSTO =======================
  secao('Cálculo do imposto');
  const c6 = W / 6;
  const imp: [string, string, boolean?][] = [
    ['Base de cálculo do ICMS', moeda(0)], ['Valor do ICMS', moeda(nota.valorIcms)], ['Base de cálculo ICMS ST', moeda(0)],
    ['Valor do ICMS substituição', moeda(0)], ['V. aprox. tributos (Lei 12.741)', moeda(nota.itens.reduce((s, i) => s + (i.valorTributosAprox || 0), 0))],
    ['Valor total dos produtos', moeda(nota.valorProdutos), true],
  ];
  imp.forEach(([r, val, b], i) => cel(x0 + i * c6, y, c6, h, r, val, { align: 'right', bold: b }));
  y += h;
  const imp2: [string, string, boolean?][] = [
    ['Valor do frete', moeda(nota.valorFrete)], ['Valor do seguro', moeda(0)], ['Desconto', moeda(nota.valorDesconto)],
    ['Outras despesas acessórias', moeda(nota.valorOutras)], ['Valor total do IPI', moeda(0)], ['Valor total da nota', moeda(nota.valorTotal), true],
  ];
  imp2.forEach(([r, val, b], i) => cel(x0 + i * c6, y, c6, h, r, val, { align: 'right', bold: b, fill: i === 5 ? ROSA : '#ffffff', size: i === 5 ? 8.5 : 7.5 }));
  y += h + 4;

  // ======================= TRANSPORTADOR =======================
  // O XML gerado pelo sistema leva só a modalidade do frete; os demais campos ficam para preenchimento quando houver.
  secao('Transportador / Volumes transportados');
  const freteTxt: Record<number, string> = {
    0: '0 - Contratação do remetente (CIF)', 1: '1 - Contratação do destinatário (FOB)', 2: '2 - Contratação de terceiros',
    3: '3 - Transporte próprio (remetente)', 4: '4 - Transporte próprio (destinatário)', 9: '9 - Sem ocorrência de transporte',
  };
  cel(x0, y, W * 0.36, h, 'Nome / Razão social', '');
  cel(x0 + W * 0.36, y, W * 0.26, h, 'Frete por conta', freteTxt[nota.fretePorConta] || freteTxt[9]);
  cel(x0 + W * 0.62, y, W * 0.1, h, 'Código ANTT', '');
  cel(x0 + W * 0.72, y, W * 0.09, h, 'Placa do veículo', '');
  cel(x0 + W * 0.81, y, W * 0.04, h, 'UF', '');
  cel(x0 + W * 0.85, y, W * 0.15, h, 'CNPJ / CPF', '');
  y += h;
  cel(x0, y, W * 0.36, h, 'Endereço', '');
  cel(x0 + W * 0.36, y, W * 0.26, h, 'Município', '');
  cel(x0 + W * 0.62, y, W * 0.04, h, 'UF', '');
  cel(x0 + W * 0.66, y, W * 0.34, h, 'Inscrição estadual', '');
  y += h;
  cel(x0, y, W * 0.12, h, 'Quantidade', '');
  cel(x0 + W * 0.12, y, W * 0.2, h, 'Espécie', '');
  cel(x0 + W * 0.32, y, W * 0.17, h, 'Marca', '');
  cel(x0 + W * 0.49, y, W * 0.17, h, 'Numeração', '');
  cel(x0 + W * 0.66, y, W * 0.17, h, 'Peso bruto', '', { align: 'right' });
  cel(x0 + W * 0.83, y, W * 0.17, h, 'Peso líquido', '', { align: 'right' });
  y += h + 4;

  // ======================= PRODUTOS =======================
  type Col = { t: string; w: number; a: 'left' | 'center' | 'right' };
  const cols: Col[] = [
    { t: 'CÓDIGO', w: 0.105, a: 'left' }, { t: 'DESCRIÇÃO DO PRODUTO / SERVIÇO', w: 0.255, a: 'left' }, { t: 'NCM/SH', w: 0.065, a: 'center' },
    { t: 'O/CST', w: 0.045, a: 'center' }, { t: 'CFOP', w: 0.042, a: 'center' }, { t: 'UN', w: 0.032, a: 'center' }, { t: 'QUANT.', w: 0.055, a: 'right' },
    { t: 'V. UNITÁRIO', w: 0.075, a: 'right' }, { t: 'V. TOTAL', w: 0.078, a: 'right' }, { t: 'BC ICMS', w: 0.06, a: 'right' }, { t: 'V. ICMS', w: 0.055, a: 'right' },
    { t: 'V. IPI', w: 0.045, a: 'right' }, { t: 'ALÍQ.\nICMS', w: 0.044, a: 'center' }, { t: 'ALÍQ.\nIPI', w: 0.044, a: 'center' },
  ];
  const soma = cols.reduce((s, c) => s + c.w, 0);
  cols.forEach((c) => (c.w /= soma));
  const hHead = 15;
  let yTabIni = y;
  let idx = 0;

  const grade = () => {
    // fecha a grade da tabela desta folha
    let cx = x0;
    doc.lineWidth(0.3).strokeColor('#d1d5db');
    for (const c of cols) {
      doc.moveTo(cx, yTabIni).lineTo(cx, y).stroke();
      cx += c.w * W;
    }
    doc.rect(x0, yTabIni, W, y - yTabIni).lineWidth(0.5).stroke(BORDA);
  };
  const cabecalhoTabela = () => {
    secao('Dados dos produtos / serviços');
    yTabIni = y;
    doc.rect(x0, y, W, hHead).fill(ESCURO);
    let cx = x0;
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(5);
    for (const c of cols) {
      doc.text(c.t, cx + 2, c.t.includes('\n') ? y + 2.3 : y + 5, { width: c.w * W - 4, align: c.a });
      cx += c.w * W;
    }
    y += hHead;
    idx = 0;
  };
  const novaFolha = () => {
    grade();
    doc.addPage();
    y = margem;
    cabecalho('?/?');
    cabecalhoTabela();
  };

  cabecalhoTabela();
  for (const it of nota.itens) {
    const desc = it.descricao + (it.informacoesAdicionais ? '\n' + it.informacoesAdicionais : '');
    doc.font('Helvetica').fontSize(6.3);
    const hDesc = doc.heightOfString(desc, { width: cols[1].w * W - 4 });
    const hr = Math.max(13, hDesc + 4);
    if (y + hr > fundo) novaFolha();
    if (idx % 2 === 1) doc.rect(x0, y, W, hr).fill('#f7f8f9');
    const vals = [
      it.codigo, desc, it.ncm, String(it.origem ?? 0) + (it.csosn || it.cst || ''), it.cfop, it.unidade,
      it.quantidade.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 }), moeda(it.valorUnitario), moeda(it.valorTotal),
      moeda(it.icmsBase), moeda(it.icmsValor), moeda(0), moeda(it.icmsAliquota), moeda(0),
    ];
    let cx = x0;
    doc.fillColor('#111111');
    cols.forEach((c, i) => {
      let fs = 6.3;
      // código longo diminui a fonte até caber numa linha
      if (i === 0) while (fs > 4 && doc.font('Helvetica').fontSize(fs).widthOfString(String(vals[i] ?? '')) > c.w * W - 4) fs -= 0.2;
      doc.font('Helvetica').fontSize(fs).text(String(vals[i] ?? ''), cx + 2, y + 3, { width: c.w * W - 4, align: c.a });
      cx += c.w * W;
    });
    y += hr;
    idx++;
  }

  // ======================= DADOS ADICIONAIS =======================
  const pedido = nota.venda ? 'Pedido de venda nº ' + nota.venda.numero : '';
  const infAd = montarInfCpl(nota.informacoesComplementares, nota.infCplPadrao, [
    homolog ? 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL' : '',
    pedido,
    nota.os ? 'Ordem de serviço nº ' + nota.os.numero : '',
  ]);
  const wInf = W * 0.7;
  doc.font('Helvetica').fontSize(6.3);
  const hAd = Math.max(62, Math.ceil(doc.heightOfString(infAd || ' ', { width: wInf - 6, lineGap: 1 })) + 16);

  // linhas vazias até o fim da folha (como no DANFE tradicional), deixando espaço para os dados adicionais
  const limiteTabela = fundo - 5 - 10 - hAd;
  if (y > limiteTabela && y + 5 + 10 + hAd > fundo) {
    // não cabe nesta folha: fecha a tabela e põe os dados adicionais na folha seguinte
    grade();
    doc.addPage();
    y = margem;
    cabecalho('?/?');
  } else {
    while (y + 13 <= limiteTabela) {
      if (idx % 2 === 1) doc.rect(x0, y, W, 13).fill('#f7f8f9');
      y += 13;
      idx++;
    }
    grade();
    y += 5;
  }

  secao('Dados adicionais');
  doc.rect(x0, y, wInf, hAd).lineWidth(0.5).stroke(BORDA);
  doc.rect(x0 + wInf, y, W - wInf, hAd).stroke(BORDA);
  doc.font('Helvetica').fontSize(4.8).fillColor(ROTULO).text('INFORMAÇÕES COMPLEMENTARES', x0 + 3, y + 2.5, { lineBreak: false });
  doc.text('RESERVADO AO FISCO', x0 + wInf + 3, y + 2.5, { lineBreak: false });
  doc.font('Helvetica').fontSize(6.3).fillColor('#111111').text(infAd, x0 + 3, y + 10, { width: wInf - 6, lineGap: 1 });
  y += hAd;

  // ======================= FOLHAS, MARCA D'ÁGUA E RODAPÉ COM VERSÍCULO =======================
  const totalPaginas = doc.bufferedPageRange().count;
  for (let p = 0; p < totalPaginas; p++) {
    doc.switchToPage(p);
    doc.page.margins.bottom = 0;
    if (totalPaginas > 1) {
      // corrige "FOLHA ?/?" das folhas seguintes e "1/1" da primeira
      const xD = x0 + wEmit;
      const yFolha = (p === 0 ? margem + hCan + 7 : margem) + 74;
      doc.rect(xD + 2, yFolha - 1, wDanfe - 4, 9).fill('#ffffff');
      doc.font('Helvetica').fontSize(6.5).fillColor(ESCURO).text('FOLHA ' + (p + 1) + '/' + totalPaginas, xD, yFolha, { width: wDanfe, align: 'center', lineBreak: false });
    }
    if (cancelada) {
      doc.save().rotate(-30, { origin: [297, 420] }).font('Helvetica-Bold').fontSize(60).fillColor('#dc2626').opacity(0.35).text('CANCELADA', 100, 380, { width: 400, align: 'center' }).restore();
    } else if (nota.situacao !== 'AUTORIZADA') {
      doc.save().rotate(-30, { origin: [297, 420] }).font('Helvetica-Bold').fontSize(40).fillColor('#dc2626').opacity(0.3).text('SEM VALOR FISCAL', 60, 390, { width: 480, align: 'center' }).restore();
    }
    // versículo sorteado a cada impressão, como no pedido/orçamento e nos demais documentos
    const v = sortearVersiculo();
    doc.moveTo(x0, yRod).lineTo(x0 + W, yRod).lineWidth(0.6).stroke('#dddddd');
    doc.rect(x0, yRod - 0.3, 40, 0.9).fill(VERMELHO);
    const tV = '“' + v.texto + '”  ';
    const tR = '— ' + v.ref;
    doc.font('Times-Italic').fontSize(8);
    const wV = doc.widthOfString(tV);
    doc.font('Helvetica-Bold').fontSize(7);
    const wR = doc.widthOfString(tR);
    const xV = x0 + Math.max(0, (W - wV - wR) / 2);
    doc.font('Times-Italic').fontSize(8).fillColor('#374151').text(tV, xV, yRod + 4.5, { lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(7).fillColor(VERMELHO).text(tR, xV + wV, yRod + 5.3, { lineBreak: false });
  }

  return pdfParaBuffer(doc);
}

/** DANFE NFC-e (modelo 65) — cupom 80mm com QR Code. */
export async function gerarDanfeNfce(emp: Empresa, nota: NotaCompleta): Promise<Buffer> {
  const largura = 226.77; // 80mm
  const doc = new PDFDocument({ size: [largura, 640 + nota.itens.length * 26], margin: 8, info: { Title: nomeArquivoDanfe(nota).replace(/\.pdf$/i, '') } });
  const W = largura - 16;
  let y = 10;
  const texto = (txt: string, opts: { size?: number; bold?: boolean; align?: 'left' | 'center' | 'right'; x?: number; w?: number } = {}) => {
    doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size ?? 7);
    const w = opts.w ?? W;
    const h = doc.heightOfString(txt || ' ', { width: w });
    doc.text(txt || ' ', opts.x ?? 8, y, { width: w, align: opts.align ?? 'center' });
    y += h + 1;
  };
  const par = (l: string, v: string, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 8 : 7);
    doc.text(l, 8, y, { width: W * 0.62, align: 'left' });
    doc.text(v, 8 + W * 0.62, y, { width: W * 0.38, align: 'right' });
    y += (bold ? 10 : 9);
  };
  const linha = () => {
    doc.moveTo(8, y + 1).lineTo(8 + W, y + 1).lineWidth(0.5).dash(2, { space: 2 }).stroke('#000');
    doc.undash();
    y += 5;
  };

  const logo = await logoParaPdf(emp.logoPath);
  if (logo) {
    try {
      doc.image(logo, 8 + (W - 130) / 2, y, { fit: [130, 42], align: 'center', valign: 'center' });
      y += 46;
    } catch {
      /* logo inválido: segue sem */
    }
  }
  texto(emp.nomeFantasia || emp.razaoSocial, { size: 9, bold: true });
  texto(`CNPJ ${docFmt(emp.cnpj)}   IE ${emp.ie || 'ISENTO'}`, { size: 6.5 });
  texto(`${emp.logradouro || ''}, ${emp.numero || ''} - ${emp.bairro || ''} - ${emp.municipio || ''}/${emp.uf || ''}`, { size: 6.5 });
  linha();
  texto('DANFE NFC-e — Documento Auxiliar da Nota Fiscal de Consumidor Eletrônica', { size: 7, bold: true });
  if (nota.ambiente === 2) texto('EMITIDA EM AMBIENTE DE HOMOLOGAÇÃO - SEM VALOR FISCAL', { size: 6.5, bold: true });
  linha();
  doc.font('Helvetica-Bold').fontSize(6.5);
  doc.text('CÓD', 8, y, { width: 32 }); doc.text('DESCRIÇÃO', 42, y, { width: W - 34 });
  y += 9;
  doc.font('Helvetica').fontSize(6.5);
  for (const it of nota.itens) {
    doc.text(it.codigo.slice(0, 10), 8, y, { width: 34 });
    const h = doc.heightOfString(it.descricao, { width: W - 34 });
    doc.text(it.descricao, 42, y, { width: W - 34 });
    y += h + 1;
    doc.text(`${it.quantidade.toLocaleString('pt-BR')} ${it.unidade} x ${moeda(it.valorUnitario)}`, 42, y, { width: (W - 34) * 0.6 });
    doc.text(moeda(it.valorTotal), 42 + (W - 34) * 0.6, y, { width: (W - 34) * 0.4, align: 'right' });
    y += 10;
  }
  linha();
  par('Qtd. total de itens', String(nota.itens.length));
  par('Valor total dos produtos', moeda(nota.valorProdutos));
  if (nota.valorDesconto) par('Desconto', `- ${moeda(nota.valorDesconto)}`);
  par('VALOR A PAGAR', moeda(nota.valorTotal), true);
  const formas: Record<string, string> = { '01': 'Dinheiro', '02': 'Cheque', '03': 'Cartão de crédito', '04': 'Cartão de débito', '05': 'Crédito loja', '15': 'Boleto', '16': 'Depósito', '17': 'PIX', '18': 'Transferência', '99': 'Outros' };
  par(`Pagamento: ${formas[nota.formaPagamentoFiscal] || nota.formaPagamentoFiscal}`, moeda(nota.valorTotal));
  linha();
  texto(`Consulte pela chave de acesso em ${nota.urlChave || 'www.nfce.fazenda.sp.gov.br/consulta'}`, { size: 6 });
  texto(nota.chave ? formatarChave(nota.chave) : '', { size: 6.5, bold: true });
  linha();
  if (nota.contato?.documento) texto(`CONSUMIDOR: ${docFmt(nota.contato.documento)} ${nota.contato.nome}`, { size: 6.5 });
  else texto('CONSUMIDOR NÃO IDENTIFICADO', { size: 6.5 });
  texto(`NFC-e nº ${nota.numero}  Série ${nota.serie}  —  ${dataFmt(nota.dataEmissao)} ${horaFmt(nota.dataEmissao)}`, { size: 6.5 });
  if (nota.protocolo) texto(`Protocolo de autorização: ${nota.protocolo}  ${dataFmt(nota.dataAutorizacao)} ${horaFmt(nota.dataAutorizacao)}`, { size: 6.5 });
  if (nota.qrCode) {
    const qr = await QRCode.toBuffer(nota.qrCode, { margin: 1, width: 150 });
    doc.image(qr, (largura - 110) / 2, y + 4, { width: 110 });
    y += 120;
  }
  const trib = nota.itens.reduce((s, i) => s + (i.valorTributosAprox || 0), 0);
  if (trib) texto(`Tributos totais incidentes (Lei Federal 12.741/2012): R$ ${moeda(trib)}`, { size: 6 });
  if (nota.situacao === 'CANCELADA') texto('*** NFC-e CANCELADA ***', { size: 9, bold: true });
  return pdfParaBuffer(doc);
}
