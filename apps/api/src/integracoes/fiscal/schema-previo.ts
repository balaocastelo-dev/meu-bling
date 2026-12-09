/**
 * Conferência do XML da NF-e ANTES de mandar para a SEFAZ.
 * Pega os erros de schema mais comuns (rejeição 225) e diz o campo e onde corrigir,
 * em vez de deixar a SEFAZ devolver só "Falha no Schema XML do lote de NFe".
 * Não substitui o XSD: cobre os campos que já causaram 225 ou que costumam vir vazios/errados.
 */
export interface ProblemaSchema {
  campo: string;
  onde: string;
  problema: string;
}

import { XMLParser } from 'fast-xml-parser';

type No = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  isArray: (nome) => nome === 'det' || nome === 'detPag' || nome === 'dup',
});

function filhos(el: No | null | undefined, nome: string): No[] {
  if (!el) return [];
  const v = el[nome];
  if (v === undefined || v === null) return [];
  const lista = Array.isArray(v) ? v : [v];
  return lista.map((x) => (x !== null && typeof x === 'object' ? (x as No) : ({ '#text': x } as No)));
}
function filho(el: No | null | undefined, nome: string): No | null {
  return filhos(el, nome)[0] ?? null;
}
function caminho(raiz: No | null, partes: string[]): No | null {
  let atual: No | null = raiz;
  for (const p of partes) {
    atual = filho(atual, p);
    if (!atual) return null;
  }
  return atual;
}
function txt(el: No | null): string {
  if (!el) return '';
  const v = el['#text'];
  return v === undefined || v === null ? '' : String(v);
}
function atributo(el: No, nome: string): string {
  const v = el[`@_${nome}`];
  return v === undefined || v === null ? '' : String(v);
}

export function conferirSchemaNfe(xml: string): ProblemaSchema[] {
  const problemas: ProblemaSchema[] = [];
  let doc: No;
  try {
    doc = parser.parse(xml) as No;
  } catch {
    return [{ campo: 'XML', onde: 'nota', problema: 'o XML gerado não é um XML válido (caractere proibido).' }];
  }
  const infNFe = filho(doc, 'infNFe') ?? caminho(doc, ['NFe', 'infNFe']) ?? caminho(doc, ['enviNFe', 'NFe', 'infNFe']);
  if (!infNFe) return [{ campo: 'infNFe', onde: 'nota', problema: 'XML sem infNFe.' }];

  const add = (campo: string, onde: string, problema: string) => problemas.push({ campo, onde, problema });

  // destinatário
  const dest = filho(infNFe, 'dest');
  if (dest) {
    const ie = filho(dest, 'IE');
    const ind = txt(filho(dest, 'indIEDest'));
    if (ie && !/^[0-9]{2,14}$/.test(txt(ie))) {
      add('IE do destinatário', 'cadastro do cliente', `a Inscrição Estadual saiu "${txt(ie)}"; ela só aceita números (2 a 14 dígitos). Se o cliente não é contribuinte, deixe a IE em branco e marque "não contribuinte".`);
    }
    if (ind === '1' && !ie) add('IE do destinatário', 'cadastro do cliente', 'o cliente está como contribuinte (indIEDest=1), mas a IE não foi informada.');
    if ((ind === '2' || ind === '9') && ie) add('IE do destinatário', 'cadastro do cliente', `o cliente está como ${ind === '2' ? 'isento' : 'não contribuinte'} (indIEDest=${ind}) e mesmo assim a IE foi enviada.`);
    const cnpj = filho(dest, 'CNPJ');
    if (cnpj && !/^[0-9]{14}$/.test(txt(cnpj))) add('CNPJ do destinatário', 'cadastro do cliente', `CNPJ "${txt(cnpj)}" não tem 14 dígitos.`);
    const cpf = filho(dest, 'CPF');
    if (cpf && !/^[0-9]{11}$/.test(txt(cpf))) add('CPF do destinatário', 'cadastro do cliente', `CPF "${txt(cpf)}" não tem 11 dígitos.`);
    conferirEndereco(filho(dest, 'enderDest'), 'do destinatário', 'cadastro do cliente', add);
  }
  conferirEndereco(caminho(infNFe, ['emit', 'enderEmit']), 'do emitente', 'cadastro da empresa', add);

  // itens
  for (const det of filhos(infNFe, 'det')) {
    const n = atributo(det, 'nItem') || '?';
    const prod = filho(det, 'prod');
    const ncm = txt(filho(prod, 'NCM'));
    if (!/^([0-9]{2}|[0-9]{8})$/.test(ncm)) add(`NCM do item ${n}`, 'cadastro do produto', `NCM "${ncm}" inválido (precisa de 8 dígitos).`);
    const cfop = txt(filho(prod, 'CFOP'));
    if (!/^[123567][0-9]{3}$/.test(cfop)) add(`CFOP do item ${n}`, 'nota', `CFOP "${cfop}" inválido.`);
    for (const tag of ['uCom', 'uTrib']) {
      const u = txt(filho(prod, tag));
      if (!u || u.length > 6) add(`Unidade do item ${n}`, 'cadastro do produto', `unidade "${u}" inválida (1 a 6 caracteres).`);
    }
    for (const tag of ['cEAN', 'cEANTrib']) {
      const g = filho(prod, tag);
      if (g && !/^([0-9]{0}|[0-9]{8}|[0-9]{12,14}|SEM GTIN)$/.test(txt(g))) add(`GTIN do item ${n}`, 'cadastro do produto', `código de barras "${txt(g)}" inválido (use SEM GTIN se não houver).`);
    }
  }

  // textos livres: TString
  const TSTRING = /^[!-ÿ]([ -ÿ]*[!-ÿ])?$/;
  const textos: [No | null, string, string][] = [
    [caminho(infNFe, ['infAdic', 'infCpl']), 'Informações complementares', 'nota'],
    [caminho(infNFe, ['dest', 'xNome']), 'Nome do destinatário', 'cadastro do cliente'],
    ...filhos(infNFe, 'det').map((d): [No | null, string, string] => [caminho(d, ['prod', 'xProd']), `Descrição do item ${atributo(d, 'nItem') || '?'}`, 'item da nota']),
  ];
  for (const [el, campo, onde] of textos) {
    if (!el) continue;
    const v = txt(el);
    if (v && !TSTRING.test(v)) add(campo, onde, 'tem caractere que a SEFAZ não aceita (espaço no começo/fim, tabulação, quebra de linha ou símbolo fora do padrão).');
  }
  return problemas;
}

function conferirEndereco(ender: No | null, quem: string, onde: string, add: (c: string, o: string, p: string) => void) {
  if (!ender) return;
  const cMun = txt(filho(ender, 'cMun'));
  if (!/^[0-9]{7}$/.test(cMun)) add(`Código do município ${quem}`, onde, `código IBGE "${cMun}" inválido (7 dígitos).`);
  const cep = filho(ender, 'CEP');
  if (cep && !/^[0-9]{8}$/.test(txt(cep))) add(`CEP ${quem}`, onde, `CEP "${txt(cep)}" inválido (8 dígitos).`);
  const fone = filho(ender, 'fone');
  if (fone && !/^[0-9]{6,14}$/.test(txt(fone))) add(`Telefone ${quem}`, onde, `telefone "${txt(fone)}" inválido (6 a 14 dígitos).`);
  for (const tag of ['xLgr', 'nro', 'xBairro', 'xMun']) {
    const el = filho(ender, tag);
    if (el && !txt(el).trim()) add(`Endereço ${quem} (${tag})`, onde, 'campo do endereço vazio.');
  }
}

export function mensagemProblemasSchema(p: ProblemaSchema[]): string {
  return `A nota não foi enviada: o XML seria rejeitado pela SEFAZ (225). ${p.map((x) => `${x.campo} — ${x.problema} (${x.onde})`).join(' ')}`;
}
