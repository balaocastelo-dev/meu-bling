/**
 * PDF do pedido de venda / orçamento (A4) — para anexar no e-mail e mandar como documento no WhatsApp.
 * Layout no modelo da proposta CEASA aprovado pelo Thiago (2026-12-14): foto da fachada,
 * logo, caixas EMITENTE/CLIENTE, tabela com cabeçalho preto, total em faixa rosa,
 * caixa de Condições com borda vermelha, assinaturas e rodapé. 1 folha quando couber.
 * Gerado com pdfkit (sem navegador no servidor).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { env } from '../../lib/env.js';
import { arredondar } from '../../lib/util.js';
import { dadosEmpresa, enderecoLinha, formatarDocumento, formatarTelefone } from '../comum/html.js';
import { logoParaPdf } from '../comum/logo.js';
import { nomeArquivoDocumento } from '../comum/nome-arquivo.js';
import type { carregarVenda } from './service.js';
import { garantiaDoItemDaVenda } from '../documentos/classificar.js';
import { FACHADA_JPEG_BASE64 } from './fachada.js';
import { rotuloGarantia } from '../documentos/prazo.js';

type Venda = Awaited<ReturnType<typeof carregarVenda>>;

const moeda = (v: number | null | undefined) => 'R$ ' + (v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtd = (v: number) => (Number.isInteger(v) ? String(v) : v.toLocaleString('pt-BR', { maximumFractionDigits: 4 }));
const data = (d?: Date | string | null) => (d ? new Date(d).toLocaleDateString('pt-BR') : '');

// Identidade da loja no modelo aprovado (usada quando o cadastro da empresa não traz o campo)
const WHATSAPP_LOJA = '(19) 98751-0267';
const SITE_LOJA = 'www.balao.info';
const RESPONSAVEL = 'Thiago Gabriel Morales Herrera';

const VERMELHO = '#d71920';
const PRETO = '#111111';
const CINZA = '#555555';
const CINZA_CLARO = '#6b7280';

/** Asset visual do modelo (fachada/logo) em apps/api/assets — null se faltar (PDF sai sem a imagem). */
function assetModelo(nome: string): string | null {
  const aqui = path.dirname(fileURLToPath(import.meta.url));
  const candidatos = [
    path.join(aqui, '../../../assets', nome), // src/modules/vendas ou dist/modules/vendas -> apps/api/assets
    path.join(process.cwd(), 'assets', nome), // rodando de apps/api
    path.join(process.cwd(), 'apps/api/assets', nome), // rodando da raiz do repo
  ];
  return candidatos.find((p) => fs.existsSync(p)) || null;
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

function linhaGarantia(v: Venda, i: Venda['itens'][number]): string | null {
  if (i.produto?.tipo === 'S') return null;
  const g = garantiaDoItemDaVenda(v, i);
  if (!g.dias && g.meses == null) return null;
  return `Garantia: ${rotuloGarantia(g.texto, g.validaAte)}`;
}

function fretePorConta(v: number) {
  return ({ 0: 'Emitente (CIF)', 1: 'Destinatário (FOB)', 2: 'Terceiros', 9: 'Sem frete' } as Record<number, string>)[v] || String(v);
}

/** Nome do arquivo público do PDF (ex.: Orcamento-12-Jose-da-Silva.pdf / Pedido-25070-Kairo-Costa.pdf). */
export function nomeArquivoPdf(v: { tipo: string; numero: number; contato?: { nome?: string | null } | null }) {
  return nomeArquivoDocumento({
    tipo: v.tipo === 'ORCAMENTO' ? 'Orcamento' : 'Pedido',
    numero: v.numero,
    nomePessoa: v.contato?.nome,
  });
}

export async function pdfVenda(v: Venda): Promise<Buffer> {
  const emp = await dadosEmpresa();
  const c = v.contato;
  const orcamento = v.tipo === 'ORCAMENTO';
  const titulo = orcamento ? 'Orçamento / Proposta' : 'Pedido de Venda';
  const descontoCalc = v.descontoTipo === 'PERCENTUAL' ? arredondar(v.totalProdutos * (v.descontoValor / 100)) : v.descontoValor;
  const nomeLoja = /anchieta/i.test(emp.nome) ? emp.nome : `${emp.nome} Anchieta`;
  const site = emp.site || SITE_LOJA;
  const telefone = emp.telefone || '(19) 3255-1661';

  const doc = new PDFDocument({
    size: 'A4',
    margin: 36,
    bufferPages: true,
    info: { Title: nomeArquivoPdf(v).replace(/\.pdf$/i, ''), Author: emp.nome },
  });
  const x0 = 36;
  const W = 595.28 - 72;
  const fundo = 792; // última linha útil antes do rodapé
  let y = 30;

  const linha = (yy: number, cor = '#e5e7eb', largura = 0.6, x = x0, w = W) =>
    doc.moveTo(x, yy).lineTo(x + w, yy).lineWidth(largura).stroke(cor);
  const garantirEspaco = (h: number) => {
    if (y + h > fundo) {
      doc.addPage();
      y = 36;
      return true;
    }
    return false;
  };

  // ---- Foto da fachada (banner) + legenda
  const fachada = assetModelo('fachada.jpg') || Buffer.from(FACHADA_JPEG_BASE64, 'base64');
  if (fachada) {
    try {
      const hFoto = 60;
      doc.save();
      doc.roundedRect(x0, y, W, hFoto, 4).clip();
      doc.image(fachada, x0, y, { width: W, height: hFoto });
      doc.restore();
      y += hFoto + 3;
      doc.font('Helvetica').fontSize(6.5).fillColor(CINZA_CLARO)
        .text('Fachada · Av. Anchieta, 789 — Cambuí, Campinas-SP', x0, y, { lineBreak: false });
      y += 11;
    } catch {
      /* asset inválido: segue sem a foto */
    }
  }

  // ---- Cabeçalho: logo + nome à esquerda; dados da empresa/documento à direita
  const yCab = y;
  let xNome = x0;
  const logoModelo = assetModelo('logo-balao.png');
  const logoEmpresa = logoModelo ? null : await logoParaPdf(emp.logoPath);
  const logo = logoModelo || logoEmpresa;
  if (logo) {
    try {
      doc.image(logo, x0, yCab + 2, { fit: [132, 40] });
      xNome = x0 + 142;
    } catch {
      /* logo inválido: segue sem */
    }
  }
  doc.font('Helvetica-Bold').fontSize(13.5).fillColor(PRETO).text(nomeLoja, xNome, yCab + 4, { width: 215, lineBreak: false });
  doc.font('Helvetica').fontSize(7).fillColor(CINZA)
    .text('COMÉRCIO E ASSISTÊNCIA TÉCNICA', xNome, yCab + 22, { characterSpacing: 0.8, lineBreak: false });

  const xDir = x0 + W - 205;
  const linhasDir: Array<[string, boolean]> = [];
  if (emp.cnpj) linhasDir.push([`CNPJ ${emp.cnpj}`, true]);
  if (emp.endereco) {
    // modelo: "Av. Anchieta, 789 — Cambuí" numa linha, "Campinas-SP · CEP ..." na outra
    const partes = emp.endereco.split(' — ');
    linhasDir.push([partes.slice(0, 2).join(' — '), false]);
    if (partes.length > 2) linhasDir.push([partes.slice(2).join(' · '), false]);
  }
  linhasDir.push([`${telefone} · WhatsApp ${WHATSAPP_LOJA}`, false]);
  linhasDir.push([site, false]);
  let yDir = yCab;
  for (const [txt, negrito] of linhasDir) {
    doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.8).fillColor(negrito ? PRETO : CINZA)
      .text(txt, xDir, yDir, { width: 205, align: 'right' });
    yDir = doc.y + 0.5;
  }
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(PRETO)
    .text(`Nº ${v.numero}`, xDir, yDir + 2, { width: 205, align: 'right', lineBreak: false });
  yDir += 15;
  doc.font('Helvetica').fontSize(8).fillColor(CINZA)
    .text(`Data: ${data(v.data)}`, xDir, yDir, { width: 205, align: 'right', lineBreak: false });
  yDir += 11;
  if (orcamento && v.validade) {
    doc.font('Helvetica-Bold').fontSize(8).fillColor(PRETO)
      .text(`Validade: ${data(v.validade)}`, xDir, yDir, { width: 205, align: 'right', lineBreak: false });
    yDir += 11;
  } else if (!orcamento && v.dataPrevista) {
    doc.font('Helvetica').fontSize(8).fillColor(CINZA)
      .text(`Previsão: ${data(v.dataPrevista)}`, xDir, yDir, { width: 205, align: 'right', lineBreak: false });
    yDir += 11;
  }

  // ---- Título com linha vermelha
  y = Math.max(yCab + 48, yDir - 24);
  doc.font('Helvetica-Bold').fontSize(19).fillColor(PRETO).text(titulo, x0, y, { lineBreak: false });
  y += 26;
  linha(y, VERMELHO, 1.6);
  y += 7;
  const subtitulo = [
    `Situação: ${v.situacao.nome}`,
    v.nota ? `NF-e ${v.nota.numero}/${v.nota.serie} — ${v.nota.situacao}` : '',
    v.vendedor?.nome ? `Vendedor: ${v.vendedor.nome}` : '',
    v.numeroPedidoLoja ? `Pedido loja ${v.numeroPedidoLoja}` : '',
  ].filter(Boolean).join('  ·  ');
  if (subtitulo) {
    doc.font('Helvetica').fontSize(7.8).fillColor(CINZA_CLARO).text(subtitulo, x0, y, { width: W, lineBreak: false });
    y += 13;
  }

  // ---- Caixas EMITENTE / CLIENTE
  const caixa = (x: number, w: number, rotulo: string, linhas: Array<[string, boolean]>) => {
    const h = 15 + linhas.length * 11 + 7;
    doc.roundedRect(x, y, w, h, 4).fillAndStroke('#f8f8f8', '#dddddd');
    doc.font('Helvetica').fontSize(7).fillColor(CINZA_CLARO)
      .text(rotulo, x + 10, y + 7, { characterSpacing: 1.2, lineBreak: false });
    let yy = y + 19;
    for (const [txt, negrito] of linhas) {
      doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.3).fillColor(PRETO);
      let t = txt;
      while (t.length > 4 && doc.widthOfString(t) > w - 20) t = t.slice(0, -2).trimEnd() + '…';
      doc.text(t, x + 10, yy, { lineBreak: false });
      yy += 11;
    }
    return h;
  };
  const wCaixa = (W - 10) / 2;
  const linhasEmitente: Array<[string, boolean]> = [
    [nomeLoja, true],
    [[emp.cnpj ? `CNPJ ${emp.cnpj}` : '', 'Simples Nacional'].filter(Boolean).join(' · '), false],
    [`Responsável: ${RESPONSAVEL}`, false],
    [`Tel. ${telefone} · WhatsApp ${WHATSAPP_LOJA}`, false],
  ];
  const docCliente = formatarDocumento(c.documento);
  const linhasCliente: Array<[string, boolean]> = [
    [c.nome + (c.fantasia ? ` (${c.fantasia})` : ''), true],
    [[docCliente ? `${c.tipoPessoa === 'J' ? 'CNPJ' : 'CPF'} ${docCliente}` : '', c.ie ? `IE ${c.ie}` : ''].filter(Boolean).join(' · ') || 'Sem documento cadastrado', false],
    [enderecoLinha({ ...c, municipio: null, uf: null, cep: null }) || 'Endereço não cadastrado', false],
    [[enderecoLinha({ municipio: c.municipio, uf: c.uf, cep: c.cep }), formatarTelefone(c.celular || c.telefone), c.email].filter(Boolean).join(' · ') || 'Sem contato cadastrado', false],
  ];
  const hCaixas = Math.max(caixa(x0, wCaixa, 'EMITENTE', linhasEmitente), caixa(x0 + wCaixa + 10, wCaixa, 'CLIENTE', linhasCliente));
  y += hCaixas + 14;

  // ---- Itens
  doc.font('Helvetica-Bold').fontSize(11.5).fillColor(PRETO).text('Itens', x0, y, { lineBreak: false });
  y += 16;
  linha(y, VERMELHO, 1);
  y += 6;

  const cols = [
    { t: 'ITEM', w: 34, al: 'left' as const },
    { t: 'DESCRIÇÃO', w: W - 34 - 44 - 80 - 90, al: 'left' as const },
    { t: 'QTD', w: 44, al: 'right' as const },
    { t: 'UNITÁRIO', w: 80, al: 'right' as const },
    { t: 'TOTAL', w: 90, al: 'right' as const },
  ];
  const cabecalhoItens = () => {
    doc.rect(x0, y, W, 17).fill('#1a1a1a');
    let x = x0;
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#ffffff');
    for (const cl of cols) {
      doc.text(cl.t, x + 6, y + 5, { width: cl.w - 12, align: cl.al, lineBreak: false });
      x += cl.w;
    }
    y += 17;
  };
  cabecalhoItens();

  v.itens.forEach((i, idx) => {
    const descW = cols[1].w - 12;
    const codigo = i.codigo || i.produto?.codigo || '';
    const garantia = linhaGarantia(v, i);
    const detalhes = [
      codigo ? `Código: ${codigo}` : '',
      garantia || '',
      i.desconto ? `Desconto no item: ${moeda(i.desconto)}` : '',
    ].filter(Boolean).join(' · ');
    doc.font('Helvetica-Bold').fontSize(8.6);
    const hDesc = doc.heightOfString(i.descricao, { width: descW });
    doc.font('Helvetica').fontSize(7.6);
    const hDet = detalhes ? doc.heightOfString(detalhes, { width: descW }) : 0;
    const h = Math.max(17, hDesc + hDet + 8);
    if (y + h > fundo) {
      doc.addPage();
      y = 36;
      cabecalhoItens();
    }
    let x = x0;
    doc.font('Helvetica').fontSize(8.6).fillColor(PRETO)
      .text(String(idx + 1).padStart(2, '0'), x + 6, y + 4, { width: cols[0].w - 12, lineBreak: false });
    x += cols[0].w;
    doc.font('Helvetica-Bold').fontSize(8.6).fillColor(PRETO).text(i.descricao, x + 6, y + 4, { width: descW });
    if (detalhes) doc.font('Helvetica').fontSize(7.6).fillColor(CINZA).text(detalhes, x + 6, y + 4 + hDesc + 1, { width: descW });
    x += cols[1].w;
    doc.font('Helvetica').fontSize(8.6).fillColor(PRETO)
      .text(qtd(i.quantidade), x + 6, y + 4, { width: cols[2].w - 12, align: 'right', lineBreak: false });
    x += cols[2].w;
    doc.text(moeda(i.valorUnitario), x + 6, y + 4, { width: cols[3].w - 12, align: 'right', lineBreak: false });
    x += cols[3].w;
    doc.text(moeda(i.total), x + 6, y + 4, { width: cols[4].w - 12, align: 'right', lineBreak: false });
    y += h;
    linha(y);
  });

  // ---- Ajustes (desconto/frete/outras) + faixa do Total
  const ajustes: Array<[string, string]> = [];
  if (descontoCalc) ajustes.push([`Desconto${v.descontoTipo === 'PERCENTUAL' ? ` (${v.descontoValor}%)` : ''}`, '- ' + moeda(descontoCalc)]);
  if (v.frete) ajustes.push(['Frete', moeda(v.frete)]);
  if (v.outrasDespesas) ajustes.push(['Outras despesas', moeda(v.outrasDespesas)]);
  garantirEspaco(ajustes.length * 12 + 34);
  for (const [rot, val] of ajustes) {
    y += 3;
    doc.font('Helvetica').fontSize(8.5).fillColor(CINZA).text(rot, x0 + W - 240, y, { width: 140, align: 'right', lineBreak: false });
    doc.fillColor(PRETO).text(val, x0 + W - 100, y, { width: 94, align: 'right', lineBreak: false });
    y += 12;
  }
  y += 2;
  doc.rect(x0, y, W, 26).fill('#fdecec');
  doc.font('Helvetica-Bold').fontSize(12.5).fillColor(PRETO)
    .text(`Total   ${moeda(v.total)}`, x0, y + 6, { width: W - 12, align: 'right', lineBreak: false });
  y += 26 + 12;

  // ---- Condições
  const condicoes: string[] = [];
  if (orcamento && v.validade) {
    const dias = Math.max(0, Math.round((new Date(v.validade).getTime() - new Date(v.data).getTime()) / 86400000));
    condicoes.push(`Validade: ${dias ? `${dias} dia${dias > 1 ? 's' : ''}, ` : ''}até ${data(v.validade)}.`);
  }
  if (v.parcelas.length) {
    const formas = [...new Set(v.parcelas.map((p) => p.formaPagamento?.nome).filter(Boolean))].join(', ');
    if (v.parcelas.length === 1) {
      const p = v.parcelas[0];
      condicoes.push(`Pagamento: ${moeda(p.valor)}${formas ? ` via ${formas}` : ''}, vencimento em ${data(p.dataVencimento)}.`);
    } else {
      condicoes.push(
        `Pagamento: ${v.parcelas.length} parcelas${formas ? ` via ${formas}` : ''} — ` +
          v.parcelas.map((p) => `${p.numero}/${v.parcelas.length} ${moeda(p.valor)} em ${data(p.dataVencimento)}`).join('; ') + '.',
      );
    }
  }
  if (v.transportadora || v.fretePorConta !== 9 || v.quantidadeVolumes) {
    condicoes.push(
      `Frete: ${fretePorConta(v.fretePorConta)}${v.transportadora ? ` — ${v.transportadora.nome}` : ''}` +
        `${v.quantidadeVolumes ? ` · ${v.quantidadeVolumes} volume(s)` : ''}${v.pesoBruto ? ` · ${v.pesoBruto} kg` : ''}.`,
    );
  }
  const garantias = [...new Set(v.itens.map((i) => linhaGarantia(v, i)).filter(Boolean) as string[])];
  if (garantias.length === 1) condicoes.push(garantias[0] + '.');
  if (v.observacoes) condicoes.push(v.observacoes.trim());
  condicoes.push('Empresa optante pelo Simples Nacional. Preços finais, incluindo todos os impostos.');
  condicoes.push(
    orcamento
      ? 'Orçamento sem valor fiscal. Preços sujeitos à disponibilidade de estoque. Para aprovar, responda este orçamento ou use o link enviado por e-mail/WhatsApp.'
      : 'Documento sem valor fiscal.',
  );

  const wCond = W - 28;
  doc.font('Helvetica').fontSize(8.3);
  const hCond = 24 + condicoes.reduce((s, t) => s + doc.heightOfString(t, { width: wCond - 12, lineGap: 1 }) + 3, 0) + 6;
  garantirEspaco(hCond + 70);
  const yCond = y;
  doc.rect(x0, yCond, W, hCond).fill('#f8f8f8');
  doc.rect(x0, yCond, 2.5, hCond).fill(VERMELHO);
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(PRETO).text('Condições', x0 + 14, yCond + 8, { lineBreak: false });
  let yBullet = yCond + 24;
  for (const t of condicoes) {
    doc.font('Helvetica').fontSize(8.3).fillColor(PRETO).text('•', x0 + 14, yBullet, { lineBreak: false });
    doc.text(t, x0 + 26, yBullet, { width: wCond - 12, lineGap: 1 });
    yBullet = doc.y + 3;
  }
  y = yCond + hCond + 26;

  // ---- Assinaturas
  garantirEspaco(52);
  const wAss = (W - 60) / 2;
  linha(y, PRETO, 0.7, x0 + 10, wAss);
  linha(y, PRETO, 0.7, x0 + W - 10 - wAss, wAss);
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor(PRETO)
    .text(RESPONSAVEL, x0 + 10, y + 5, { width: wAss, align: 'center', lineBreak: false });
  doc.font('Helvetica').fontSize(8).fillColor(CINZA)
    .text(`Responsável · ${nomeLoja}`, x0 + 10, y + 18, { width: wAss, align: 'center', lineBreak: false });
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor(PRETO)
    .text(orcamento ? 'Aceite do cliente' : c.nome, x0 + W - 10 - wAss, y + 5, { width: wAss, align: 'center', lineBreak: false, ellipsis: true });
  doc.font('Helvetica').fontSize(8).fillColor(CINZA)
    .text(orcamento ? 'Nome / cargo · data ___/___/______' : 'Recebi os produtos acima descritos', x0 + W - 10 - wAss, y + 18, { width: wAss, align: 'center', lineBreak: false });

  // ---- Rodapé em todas as páginas
  const totalPaginas = doc.bufferedPageRange().count;
  for (let p = 0; p < totalPaginas; p++) {
    doc.switchToPage(p);
    doc.page.margins.bottom = 0;
    linha(806, '#dddddd', 0.6);
    doc.font('Helvetica').fontSize(7).fillColor(CINZA_CLARO)
      .text(`${emp.endereco || 'Av. Anchieta, 789 — Cambuí, Campinas-SP'} · ${telefone} · ${site}`, x0, 812, { width: W - 150, lineBreak: false, ellipsis: true });
    doc.text(
      `${orcamento ? 'Orçamento' : 'Pedido'} ${v.numero} · ${totalPaginas === 1 ? '1 folha' : `página ${p + 1} de ${totalPaginas}`}`,
      x0 + W - 150, 812, { width: 150, align: 'right', lineBreak: false },
    );
  }

  return pdfParaBuffer(doc);
}

/** Gera e grava o PDF em storage/pedidos (sobrescreve a versão anterior). Retorna o caminho no disco. */
export async function gravarPdfVenda(v: Venda): Promise<string> {
  const pasta = path.join(env.STORAGE_DIR, 'pedidos');
  fs.mkdirSync(pasta, { recursive: true });
  const nome = nomeArquivoPdf(v);
  const arquivo = path.join(pasta, nome);
  fs.writeFileSync(arquivo, await pdfVenda(v));
  // só o arquivo antigo sem o cliente (Pedido-123.pdf). Notificações que já apontam para ele continuam válidas se a remoção falhar.
  const legado = `${v.tipo === 'ORCAMENTO' ? 'Orcamento' : 'Pedido'}-${v.numero}.pdf`;
  if (legado !== nome) {
    const antigo = path.join(pasta, legado);
    try {
      if (fs.existsSync(antigo)) fs.unlinkSync(antigo);
    } catch {
      /* o anexo novo já está gravado com o cliente */
    }
  }
  return arquivo;
}
