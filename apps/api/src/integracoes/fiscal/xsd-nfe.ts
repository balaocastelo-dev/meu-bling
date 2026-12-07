/**
 * Validação do XML da NF-e contra o XSD oficial (PL_009, NF-e 4.00) ANTES de enviar à SEFAZ.
 * Usa o xmllint (libxml2) compilado em WebAssembly, sem depender de programa instalado no servidor.
 * Se o XML não passa no schema, a nota não é enviada: assim a SEFAZ não devolve 225 e não bloqueia
 * o CNPJ por consumo indevido (656) depois de várias tentativas.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));

function pastaXsd(): string {
  const candidatos = [path.join(AQUI, 'xsd'), path.resolve(AQUI, '../../../src/integracoes/fiscal/xsd')];
  const achada = candidatos.find((c) => fs.existsSync(path.join(c, 'nfe_v4.00.xsd')));
  if (!achada) throw new Error('Schemas XSD da NF-e não encontrados.');
  return achada;
}

let cache: { fileName: string; contents: string }[] | null = null;
function schemas() {
  if (cache) return cache;
  const dir = pastaXsd();
  cache = ['enviNFe_v4.00.xsd', 'nfe_v4.00.xsd', 'leiauteNFe_v4.00.xsd', 'tiposBasico_v4.00.xsd', 'xmldsig-core-schema_v1.01.xsd'].map((f) => ({
    fileName: f,
    contents: fs.readFileSync(path.join(dir, f), 'utf8'),
  }));
  return cache;
}

export interface ErroXsd {
  campo: string | null;
  mensagem: string;
}

/** Traduz a mensagem do libxml2 para dizer o campo. */
function campoDoErro(msg: string): string | null {
  const m = msg.match(/Element '\{[^}]*\}([^']+)'/) || msg.match(/Element '([^']+)'/);
  return m ? m[1] : null;
}

export async function validarXsdNfe(xml: string): Promise<{ valid: boolean; erros: ErroXsd[]; indisponivel?: string }> {
  try {
    const { validateXML } = await import('xmllint-wasm');
    const todos = schemas();
    const ehLote = /<(?:\w+:)?enviNFe[\s>]/.test(xml.slice(0, 500));
    const principal = ehLote ? 'enviNFe_v4.00.xsd' : 'nfe_v4.00.xsd';
    const r = await validateXML({
      xml: [{ fileName: 'nfe.xml', contents: xml }],
      schema: todos.filter((s) => s.fileName === principal),
      preload: todos.filter((s) => s.fileName !== principal),
    });
    return {
      valid: r.valid,
      erros: r.errors.map((e) => ({ campo: campoDoErro(e.message || e.rawMessage || ''), mensagem: (e.message || e.rawMessage || '').trim() })),
    };
  } catch (e: any) {
    // se o validador não carregar, não trava a emissão: a conferência prévia por regras continua valendo
    return { valid: true, erros: [], indisponivel: String(e?.message || e) };
  }
}

const NOMES: Record<string, string> = {
  IE: 'Inscrição Estadual',
  CNPJ: 'CNPJ',
  CPF: 'CPF',
  CEP: 'CEP',
  cMun: 'código do município (IBGE)',
  fone: 'telefone',
  NCM: 'NCM',
  CFOP: 'CFOP',
  xProd: 'descrição do produto',
  infCpl: 'informações complementares',
  xNome: 'nome',
};

export function mensagemErrosXsd(erros: ErroXsd[]): string {
  const partes = erros.slice(0, 4).map((e) => (e.campo ? `${NOMES[e.campo] || e.campo}: ${e.mensagem}` : e.mensagem));
  return `A nota não foi enviada à SEFAZ: o XML não passa no schema oficial da NF-e (seria rejeição 225). ${partes.join(' | ')}`;
}
