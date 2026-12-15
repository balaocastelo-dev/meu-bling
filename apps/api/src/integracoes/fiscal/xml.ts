/**
 * Montagem do XML da NF-e / NFC-e (leiaute 4.00) a partir da NotaFiscal do banco.
 * Foco: emitente Simples Nacional (CRT=1, CSOSN), mas suporta CST (regime normal).
 */
import crypto from 'node:crypto';
import type { Empresa, NotaFiscal, NotaFiscalItem, Contato } from '@prisma/client';
import { CODIGO_UF, gerarChaveAcesso } from './chave.js';
import { AppError } from '../../lib/errors.js';

export type NotaCompleta = NotaFiscal & {
  itens: NotaFiscalItem[];
  contato: Contato | null;
  venda?: {
    id: number;
    numero: number;
    parcelas?: {
      dataVencimento?: Date | string | null;
      valor?: number | null;
      formaPagamento?: { nome: string; tipo: string; codigoFiscal: string } | null;
    }[];
  } | null;
  os?: { id: number; numero: number } | null;
  /** Texto padrão das informações complementares (configuração fiscal.infCplPadrao). undefined = usa o padrão do código; '' = não acrescenta. */
  infCplPadrao?: string | null;
};

const HOMOLOG_DEST = 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';
const HOMOLOG_PROD = 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

/** Escapa e normaliza texto para XML (sem quebras de linha, sem caracteres de controle). */
export function t(v: unknown, max = 0): string {
  let s = String(v ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (max && s.length > max) s = s.slice(0, max);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const d2 = (v: number) => (Math.round((v + Number.EPSILON) * 100) / 100).toFixed(2);
const d4 = (v: number) => (Math.round((v + Number.EPSILON) * 10000) / 10000).toFixed(4);
const dig = (v: unknown) => String(v ?? '').replace(/\D/g, '');

function fmtDataHora(d: Date): string {
  // dhEmi no fuso de Brasília (-03:00)
  const p = (n: number) => String(n).padStart(2, '0');
  const local = new Date(d.getTime() - 3 * 3600 * 1000);
  return `${local.getUTCFullYear()}-${p(local.getUTCMonth() + 1)}-${p(local.getUTCDate())}T${p(local.getUTCHours())}:${p(local.getUTCMinutes())}:${p(local.getUTCSeconds())}-03:00`;
}

function tagOpc(nome: string, valor: unknown, max = 0): string {
  const s = String(valor ?? '').trim();
  return s ? `<${nome}>${t(s, max)}</${nome}>` : '';
}

/** Grupo ICMS conforme CRT (Simples → CSOSN; Normal → CST). */
function grupoIcms(emp: Empresa, it: NotaFiscalItem): string {
  const orig = it.origem ?? 0;
  if (emp.crt === 1 || emp.crt === 2) {
    const csosn = it.csosn || emp.csosnPadrao || '102';
    switch (csosn) {
      case '101':
        return `<ICMSSN101><orig>${orig}</orig><CSOSN>101</CSOSN><pCredSN>${d4(it.icmsAliquota)}</pCredSN><vCredICMSSN>${d2(it.icmsValor)}</vCredICMSSN></ICMSSN101>`;
      case '102':
      case '103':
      case '300':
      case '400':
        return `<ICMSSN102><orig>${orig}</orig><CSOSN>${csosn}</CSOSN></ICMSSN102>`;
      case '500':
        return `<ICMSSN500><orig>${orig}</orig><CSOSN>500</CSOSN></ICMSSN500>`;
      case '900':
        return `<ICMSSN900><orig>${orig}</orig><CSOSN>900</CSOSN><modBC>3</modBC><vBC>${d2(it.icmsBase)}</vBC><pICMS>${d4(it.icmsAliquota)}</pICMS><vICMS>${d2(it.icmsValor)}</vICMS></ICMSSN900>`;
      default:
        return `<ICMSSN102><orig>${orig}</orig><CSOSN>102</CSOSN></ICMSSN102>`;
    }
  }
  const cst = it.cst || '00';
  switch (cst) {
    case '00':
      return `<ICMS00><orig>${orig}</orig><CST>00</CST><modBC>3</modBC><vBC>${d2(it.icmsBase)}</vBC><pICMS>${d4(it.icmsAliquota)}</pICMS><vICMS>${d2(it.icmsValor)}</vICMS></ICMS00>`;
    case '40':
    case '41':
    case '50':
      return `<ICMS40><orig>${orig}</orig><CST>${cst}</CST></ICMS40>`;
    case '60':
      return `<ICMS60><orig>${orig}</orig><CST>60</CST></ICMS60>`;
    default:
      return `<ICMS90><orig>${orig}</orig><CST>90</CST></ICMS90>`;
  }
}

function grupoPisCofins(tipo: 'PIS' | 'COFINS', cst: string): string {
  const c = (cst || '49').padStart(2, '0');
  if (['04', '05', '06', '07', '08', '09'].includes(c)) return `<${tipo}><${tipo}NT><CST>${c}</CST></${tipo}NT></${tipo}>`;
  if (['01', '02'].includes(c)) return `<${tipo}><${tipo}Aliq><CST>${c}</CST><vBC>0.00</vBC><p${tipo}>0.0000</p${tipo}><v${tipo}>0.00</v${tipo}></${tipo}Aliq></${tipo}>`;
  return `<${tipo}><${tipo}Outr><CST>${c}</CST><vBC>0.00</vBC><p${tipo}>0.0000</p${tipo}><v${tipo}>0.00</v${tipo}></${tipo}Outr></${tipo}>`;
}

export interface XmlMontado {
  xml: string; // <NFe>...</NFe> sem assinatura
  chave: string;
  qrCode: string | null;
  urlChave: string | null;
  dhEmi: string;
}

/** URLs de consulta de QR Code da NFC-e por UF (ambiente 1 = produção, 2 = homologação). */
export const URL_QRCODE: Record<string, { 1: string; 2: string; consulta1: string; consulta2: string }> = {
  SP: {
    1: 'https://www.nfce.fazenda.sp.gov.br/qrcode',
    2: 'https://www.homologacao.nfce.fazenda.sp.gov.br/qrcode',
    consulta1: 'https://www.nfce.fazenda.sp.gov.br/consulta',
    consulta2: 'https://www.homologacao.nfce.fazenda.sp.gov.br/consulta',
  },
  MG: { 1: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml', 2: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/qrcode.xhtml', consulta1: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/consultaarg.xhtml', consulta2: 'https://portalsped.fazenda.mg.gov.br/portalnfce/sistema/consultaarg.xhtml' },
  RS: { 1: 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx', 2: 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx', consulta1: 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx', consulta2: 'https://www.sefaz.rs.gov.br/NFCE/NFCE-COM.aspx' },
  PR: { 1: 'http://www.fazenda.pr.gov.br/nfce/qrcode', 2: 'http://www.fazenda.pr.gov.br/nfce/qrcode', consulta1: 'http://www.fazenda.pr.gov.br/nfce/consulta', consulta2: 'http://www.fazenda.pr.gov.br/nfce/consulta' },
  RJ: { 1: 'http://www4.fazenda.rj.gov.br/consultaNFCe/QRCode', 2: 'http://www4.fazenda.rj.gov.br/consultaNFCe/QRCode', consulta1: 'http://www4.fazenda.rj.gov.br/consultaNFCe/QRCode', consulta2: 'http://www4.fazenda.rj.gov.br/consultaNFCe/QRCode' },
};


/** Descrição exigida em xPag quando tPag=99 (outros). */
export function descricaoPagamentoOutros(nota: NotaCompleta): string {
  const formas = (nota.venda?.parcelas || []).map((p) => p.formaPagamento).filter((f): f is { nome: string; tipo: string; codigoFiscal: string } => !!f);
  const nome = formas.map((f) => f.nome).find((n) => n && n.trim());
  if (nome && /mercado\s*pago/i.test(nome)) return 'Link de pagamento Mercado Pago';
  if (nome && nome.trim()) return nome.trim().slice(0, 60);
  return 'Outros';
}


const centavos = (v: number) => Math.round((v || 0) * 100);

/** Data AAAA-MM-DD no fuso de Brasília. */
export function dataBrasilia(d: Date | string): string {
  const dt = d instanceof Date ? d : new Date(d);
  const local = new Date(dt.getTime() - 3 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${local.getUTCFullYear()}-${p(local.getUTCMonth() + 1)}-${p(local.getUTCDate())}`;
}

/**
 * Descontos dos itens para o XML.
 * Se a nota tem desconto maior que a soma dos descontos dos itens (desconto global da venda),
 * rateia a diferença proporcionalmente ao valor do item; os centavos que sobram vão no último item.
 * Se os itens já trazem o rateio, não soma de novo.
 */
export function descontosDosItens(itens: { valorTotal: number; desconto?: number | null }[], descontoNota: number): number[] {
  const atuais = itens.map((i) => Math.max(0, i.desconto || 0));
  const somaAtual = atuais.reduce((s, v) => s + centavos(v), 0);
  const alvo = centavos(descontoNota || 0);
  const falta = alvo - somaAtual;
  if (falta <= 0 || !itens.length) return atuais.map((v) => centavos(v) / 100);

  const bases = itens.map((i) => Math.max(0, centavos(i.valorTotal)));
  const somaBase = bases.reduce((s, v) => s + v, 0);
  const extra = bases.map(() => 0);
  if (somaBase <= 0) {
    extra[extra.length - 1] = falta;
  } else {
    let usado = 0;
    for (let i = 0; i < itens.length - 1; i++) {
      extra[i] = Math.round((falta * bases[i]) / somaBase);
      usado += extra[i];
    }
    extra[extra.length - 1] = falta - usado;
  }
  return atuais.map((v, i) => (centavos(v) + extra[i]) / 100);
}

/**
 * Rateia um valor da nota (frete, outras despesas) entre os itens, proporcional ao valor
 * de cada item; os centavos que sobram vão no último item. A SEFAZ exige que o total do
 * frete/outras da nota seja igual ao somatório dos itens (rejeições 535/536).
 */
export function rateioNosItens(itens: { valorTotal: number }[], valorNota: number): number[] {
  const alvo = centavos(valorNota || 0);
  if (alvo <= 0 || !itens.length) return itens.map(() => 0);
  const bases = itens.map((i) => Math.max(0, centavos(i.valorTotal)));
  const somaBase = bases.reduce((s, v) => s + v, 0);
  const partes = bases.map(() => 0);
  if (somaBase <= 0) {
    partes[partes.length - 1] = alvo;
  } else {
    let usado = 0;
    for (let i = 0; i < itens.length - 1; i++) {
      partes[i] = Math.round((alvo * bases[i]) / somaBase);
      usado += partes[i];
    }
    partes[partes.length - 1] = alvo - usado;
  }
  return partes.map((v) => v / 100);
}

export type ParcelaCobranca = { vencimento: string; valor: number };

/** Parcelas da venda em ordem de vencimento. */
export function parcelasOrdenadas(nota: NotaCompleta): ParcelaCobranca[] {
  const lista = (nota.venda?.parcelas || [])
    .filter((p) => p.dataVencimento)
    .map((p) => ({ vencimento: dataBrasilia(p.dataVencimento as Date | string), valor: p.valor || 0 }));
  lista.sort((a, b) => (a.vencimento < b.vencimento ? -1 : a.vencimento > b.vencimento ? 1 : 0));
  return lista;
}

/** À vista quando não há parcela com vencimento depois do dia da emissão. */
export function pagamentoAPrazo(parcelas: ParcelaCobranca[], diaEmissao: string): boolean {
  return parcelas.some((p) => p.vencimento > diaEmissao);
}


export const CHAVE_INF_CPL_PADRAO = 'fiscal.infCplPadrao';

/** Texto que entra no fim das informações complementares de toda NF-e, salvo outra configuração. */
export const INF_CPL_PADRAO =
  'Balão da Informática, a maior REDE de lojas de informática do país. Presente em mais de 50 cidades | Mais de 500 funcionários pelo Brasil | Estoque nos principais pólos Logísticos do País | Parceria com as melhores empresas de Logísticas do país - Sedex, Jadlog, Melhor envio, Mercado Envios';

function umaLinha(v: unknown): string {
  return String(v ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Informações complementares: observação da nota primeiro, texto padrão no fim.
 * Sem quebra de linha. Não repete o texto padrão se ele já estiver na observação.
 * padraoConfig undefined/null usa INF_CPL_PADRAO; string vazia desliga o texto padrão.
 */
export function montarInfCpl(especifica: string | null | undefined, padraoConfig?: string | null, extras: (string | null | undefined)[] = []): string {
  const partes: string[] = [];
  const push = (v: string) => {
    const s = umaLinha(v);
    if (!s) return;
    if (partes.some((p) => p.includes(s))) return;
    partes.push(s);
  };
  push(especifica || '');
  for (const e of extras) push(e || '');
  const padrao = padraoConfig === undefined || padraoConfig === null ? INF_CPL_PADRAO : umaLinha(padraoConfig);
  if (padrao && !partes.some((p) => p.includes(padrao))) partes.push(padrao);
  let texto = partes.join(' | ');
  if (texto.length > 5000) texto = texto.slice(0, 5000).trim();
  return texto;
}

/**
 * indIEDest do destinatário e a IE que vai no XML.
 * 1 contribuinte (CNPJ + IE só com dígitos, 2 a 14), 2 isento, 9 não contribuinte.
 * IE escrita como texto ("Isento", "não contribuinte") não tem dígitos: antes virava <IE></IE> e a SEFAZ rejeitava 225.
 * Sem IE numérica sai sempre 9 (não contribuinte), mesmo que o cadastro diga "Isento"/indicador 2:
 * regra do Thiago para associações e empresas sem IE (venda 25340, NF 2301). A tag IE nunca sai vazia nem com texto.
 */
export function ieDestinatario(
  dest: { ie?: string | null; ieIsento?: boolean | null; indicadorIe?: number | null } | null | undefined,
  docDest: string,
): { indIEDest: 1 | 2 | 9; ie: string } {
  if (!dest || docDest.length !== 14) return { indIEDest: 9, ie: '' };
  const ie = dig(dest.ie);
  if (ie.length >= 2 && ie.length <= 14) return { indIEDest: 1, ie };
  return { indIEDest: 9, ie: '' };
}

export function montarXmlNfe(emp: Empresa, nota: NotaCompleta, opts: { csc?: string | null; cscId?: string | null } = {}): XmlMontado {
  if (!emp.uf || !emp.codigoMunicipio || !emp.cnpj) throw new AppError('Complete os dados da empresa (UF, município IBGE, CNPJ) em Configurações → Empresa.', 422, 'EMPRESA_INCOMPLETA');
  if (!emp.ie && emp.crt !== 1) throw new AppError('Inscrição Estadual da empresa não informada.', 422, 'EMPRESA_INCOMPLETA');
  if (!nota.itens.length) throw new AppError('A nota não possui itens.', 422);

  const homolog = nota.ambiente === 2;
  const nfce = nota.modelo === 65;
  const dest = nota.contato;
  const cnpjEmp = dig(emp.cnpj);
  const ufEmp = emp.uf.toUpperCase();
  const cUF = CODIGO_UF[ufEmp];
  const dataEmissao = nota.dataEmissao ?? new Date();

  const { chave, cNF, cDV } = gerarChaveAcesso({ uf: ufEmp, dataEmissao, cnpj: cnpjEmp, modelo: nota.modelo, serie: nota.serie, numero: nota.numero });

  // ---- destinatário
  const docDest = dig(dest?.documento);
  if (!nfce && !docDest) throw new AppError('Para NF-e (modelo 55) é obrigatório informar CPF ou CNPJ do cliente.', 422, 'DEST_SEM_DOCUMENTO');
  const ufDest = (dest?.uf || ufEmp).toUpperCase();
  const idDest = ufDest === ufEmp ? 1 : 2;

  let xDest = '';
  if (dest && (docDest || !nfce)) {
    const nomeDest = homolog ? HOMOLOG_DEST : t(dest.nome, 60);
    const idTag = docDest.length === 14 ? `<CNPJ>${docDest}</CNPJ>` : docDest.length === 11 ? `<CPF>${docDest}</CPF>` : '';
    const temEndereco = dest.logradouro && dest.municipio && dest.codigoMunicipio && dest.uf;
    const ender = temEndereco
      ? `<enderDest><xLgr>${t(dest.logradouro, 60)}</xLgr><nro>${t(dest.numero || 'S/N', 60)}</nro>${tagOpc('xCpl', dest.complemento, 60)}<xBairro>${t(dest.bairro || 'Centro', 60)}</xBairro><cMun>${dig(dest.codigoMunicipio)}</cMun><xMun>${t(dest.municipio, 60)}</xMun><UF>${ufDest}</UF>${tagOpc('CEP', dig(dest.cep))}<cPais>1058</cPais><xPais>BRASIL</xPais>${tagOpc('fone', dig(dest.telefone || dest.celular).slice(0, 14))}</enderDest>`
      : '';
    if (!nfce && !temEndereco) throw new AppError('Endereço completo do cliente (logradouro, bairro, município com código IBGE, UF) é obrigatório para NF-e.', 422, 'DEST_SEM_ENDERECO');
    // indIEDest: 1 contribuinte, 2 isento, 9 não contribuinte.
    // A IE do destinatário só aceita dígitos (2 a 14). Texto como "Isento" virava <IE></IE> e a SEFAZ rejeitava 225.
    const ie = ieDestinatario(dest, docDest);
    let indIE = ie.indIEDest;
    const ieTag = ie.ie ? `<IE>${ie.ie}</IE>` : '';
    if (nfce) indIE = 9;
    xDest = `<dest>${idTag}<xNome>${nomeDest}</xNome>${ender}<indIEDest>${indIE}</indIEDest>${ieTag}${tagOpc('email', dest.email, 60)}</dest>`;
  }

  // ---- itens
  let vProd = 0, vDesc = 0, vTotTrib = 0, vICMS = 0, vBC = 0;
  const itensOrdenados = [...nota.itens].sort((a, b) => a.numeroItem - b.numeroItem);
  const descontosItens = descontosDosItens(itensOrdenados, nota.valorDesconto || 0);
  const fretesItens = rateioNosItens(itensOrdenados, nota.valorFrete || 0);
  const outrasItens = rateioNosItens(itensOrdenados, nota.valorOutras || 0);
  const det = itensOrdenados
    .map((it, idx) => {
      const n = idx + 1;
      const xProd = homolog && n === 1 && nfce ? HOMOLOG_PROD : t(it.descricao, 120);
      const gtin = dig(it.gtin);
      const ean = gtin && [8, 12, 13, 14].includes(gtin.length) ? gtin : 'SEM GTIN';
      vProd += it.valorTotal;
      const descontoItem = descontosItens[idx] || 0;
      vDesc += descontoItem;
      vTotTrib += it.valorTributosAprox || 0;
      vICMS += it.icmsValor || 0;
      vBC += it.icmsBase || 0;
      const cfop = dig(it.cfop) || (idDest === 1 ? emp.cfopPadraoDentroUf : emp.cfopPadraoForaUf);
      const ncm = dig(it.ncm).padStart(8, '0');
      return (
        `<det nItem="${n}"><prod>` +
        `<cProd>${t(it.codigo || String(it.produtoId || n), 60)}</cProd><cEAN>${ean}</cEAN><xProd>${xProd}</xProd><NCM>${ncm}</NCM>${tagOpc('CEST', dig(it.cest))}<CFOP>${cfop}</CFOP>` +
        `<uCom>${t(it.unidade || 'UN', 6)}</uCom><qCom>${d4(it.quantidade)}</qCom><vUnCom>${(Math.round(it.valorUnitario * 1e10) / 1e10).toFixed(10)}</vUnCom><vProd>${d2(it.valorTotal)}</vProd>` +
        `<cEANTrib>${ean}</cEANTrib><uTrib>${t(it.unidade || 'UN', 6)}</uTrib><qTrib>${d4(it.quantidade)}</qTrib><vUnTrib>${(Math.round(it.valorUnitario * 1e10) / 1e10).toFixed(10)}</vUnTrib>` +
        (descontoItem ? `<vDesc>${d2(descontoItem)}</vDesc>` : '') +
        (fretesItens[idx] ? `<vFrete>${d2(fretesItens[idx])}</vFrete>` : '') +
        (outrasItens[idx] ? `<vOutro>${d2(outrasItens[idx])}</vOutro>` : '') +
        `<indTot>1</indTot></prod>` +
        `<imposto>` +
        (it.valorTributosAprox ? `<vTotTrib>${d2(it.valorTributosAprox)}</vTotTrib>` : '') +
        `<ICMS>${grupoIcms(emp, it)}</ICMS>` +
        grupoPisCofins('PIS', it.pisCst) +
        grupoPisCofins('COFINS', it.cofinsCst) +
        `</imposto>` +
        (it.informacoesAdicionais ? `<infAdProd>${t(it.informacoesAdicionais, 500)}</infAdProd>` : '') +
        `</det>`
      );
    })
    .join('');

  const vFrete = nota.valorFrete || 0;
  const vOutro = nota.valorOutras || 0;
  // O total do desconto é a soma do que foi para os itens (inclui o rateio do desconto global).
  const vDescTotal = Math.round(vDesc * 100) / 100;
  const vNF = Math.round((vProd - vDescTotal + vFrete + vOutro) * 100) / 100;

  // ---- ide
  const dhEmi = fmtDataHora(dataEmissao);
  const ide =
    `<ide><cUF>${cUF}</cUF><cNF>${cNF}</cNF><natOp>${t(nota.naturezaOperacao || 'Venda de mercadoria', 60)}</natOp><mod>${nota.modelo}</mod><serie>${nota.serie}</serie><nNF>${nota.numero}</nNF>` +
    `<dhEmi>${dhEmi}</dhEmi>` +
    (!nfce ? `<dhSaiEnt>${fmtDataHora(nota.dataSaida ?? dataEmissao)}</dhSaiEnt>` : '') +
    `<tpNF>${nota.tipo}</tpNF><idDest>${nfce ? 1 : idDest}</idDest><cMunFG>${dig(emp.codigoMunicipio)}</cMunFG><tpImp>${nfce ? 4 : 1}</tpImp><tpEmis>1</tpEmis><cDV>${cDV}</cDV><tpAmb>${nota.ambiente}</tpAmb>` +
    `<finNFe>${nota.finalidade || 1}</finNFe><indFinal>${nfce ? 1 : nota.consumidorFinal ?? 1}</indFinal><indPres>${nfce ? 1 : nota.indicadorPresenca ?? 1}</indPres><procEmi>0</procEmi><verProc>MEUBLING 0.1</verProc></ide>`;

  // ---- emitente
  const emit =
    `<emit><CNPJ>${cnpjEmp}</CNPJ><xNome>${t(emp.razaoSocial, 60)}</xNome>${tagOpc('xFant', emp.nomeFantasia, 60)}` +
    `<enderEmit><xLgr>${t(emp.logradouro, 60)}</xLgr><nro>${t(emp.numero || 'S/N', 60)}</nro>${tagOpc('xCpl', emp.complemento, 60)}<xBairro>${t(emp.bairro, 60)}</xBairro><cMun>${dig(emp.codigoMunicipio)}</cMun><xMun>${t(emp.municipio, 60)}</xMun><UF>${ufEmp}</UF><CEP>${dig(emp.cep).padStart(8, '0')}</CEP><cPais>1058</cPais><xPais>BRASIL</xPais>${tagOpc('fone', dig(emp.telefone).slice(0, 14))}</enderEmit>` +
    `<IE>${dig(emp.ie) || 'ISENTO'}</IE>${tagOpc('IM', dig(emp.im))}<CRT>${emp.crt || 1}</CRT></emit>`;

  // ---- totais
  const total =
    `<total><ICMSTot><vBC>${d2(vBC)}</vBC><vICMS>${d2(vICMS)}</vICMS><vICMSDeson>0.00</vICMSDeson><vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet>` +
    `<vProd>${d2(vProd)}</vProd><vFrete>${d2(vFrete)}</vFrete><vSeg>0.00</vSeg><vDesc>${d2(vDescTotal)}</vDesc><vII>0.00</vII><vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>0.00</vPIS><vCOFINS>0.00</vCOFINS><vOutro>${d2(vOutro)}</vOutro><vNF>${d2(vNF)}</vNF>` +
    (vTotTrib ? `<vTotTrib>${d2(vTotTrib)}</vTotTrib>` : '') +
    `</ICMSTot></total>`;

  const transp = `<transp><modFrete>${nfce ? 9 : nota.fretePorConta ?? 9}</modFrete></transp>`;

  // ---- cobrança (NF-e) e pagamento
  // À vista (indPag=0): a SEFAZ rejeita 853 se vier <cobr>, e também se a duplicata vencer no dia da emissão.
  // A prazo: uma <dup> por parcela da venda, com o vencimento e o valor da parcela.
  const tPag = (nota.formaPagamentoFiscal || '99').padStart(2, '0');
  const diaEmissao = dhEmi.slice(0, 10);
  const parcelas = parcelasOrdenadas(nota);
  const indPag = pagamentoAPrazo(parcelas, diaEmissao) ? 1 : 0;
  const dups = parcelas
    .map((p, i) => `<dup><nDup>${String(i + 1).padStart(3, '0')}</nDup><dVenc>${p.vencimento}</dVenc><vDup>${d2(p.valor)}</vDup></dup>`)
    .join('');
  const cobr = !nfce && indPag === 1
    ? `<cobr><fat><nFat>${String(nota.numero).padStart(9, '0')}</nFat><vOrig>${d2(vNF)}</vOrig><vDesc>0.00</vDesc><vLiq>${d2(vNF)}</vLiq></fat>${dups}</cobr>`
    : '';
  const xPag = tPag === '99' ? `<xPag>${t(descricaoPagamentoOutros(nota), 60)}</xPag>` : '';
  const pag = `<pag><detPag><indPag>${indPag}</indPag><tPag>${tPag}</tPag>${xPag}<vPag>${d2(vNF)}</vPag></detPag></pag>`;

  const textoInfCpl = montarInfCpl(nota.informacoesComplementares, nota.infCplPadrao);
  const infAdic = textoInfCpl ? `<infAdic><infCpl>${t(textoInfCpl, 5000)}</infCpl></infAdic>` : '';

  const infNFe = `<infNFe Id="NFe${chave}" versao="4.00">${ide}${emit}${xDest}${det}${total}${transp}${cobr}${pag}${infAdic}</infNFe>`;

  // ---- NFC-e: QR Code (versão 2 — emissão normal)
  let qrCode: string | null = null;
  let urlChave: string | null = null;
  let infNFeSupl = '';
  if (nfce) {
    const urls = URL_QRCODE[ufEmp] || URL_QRCODE.SP;
    const amb = nota.ambiente === 1 ? 1 : 2;
    const idCsc = String(Number(opts.cscId || '1'));
    const csc = opts.csc || '';
    const params = `${chave}|2|${amb}|${idCsc}`;
    const hash = crypto.createHash('sha1').update(params + csc).digest('hex').toUpperCase();
    qrCode = `${urls[amb]}?p=${params}|${hash}`;
    urlChave = amb === 1 ? urls.consulta1 : urls.consulta2;
    infNFeSupl = `<infNFeSupl><qrCode><![CDATA[${qrCode}]]></qrCode><urlChave>${urlChave}</urlChave></infNFeSupl>`;
  }

  const xml = `<NFe xmlns="http://www.portalfiscal.inf.br/nfe">${infNFe}${infNFeSupl}</NFe>`;
  return { xml, chave, qrCode, urlChave, dhEmi };
}
