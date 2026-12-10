/**
 * NCM colado no cadastro rápido e a identidade da linha livre.
 * "8517.62.41" tem 10 caracteres; se o campo corta em 8 antes de tirar os pontos,
 * sobram "8517.62." e somem os 2 últimos dígitos.
 * A chave da pendência é o item, não a posição: quando a lista encolhe, o formulário
 * não passa a pertencer a outra linha.
 *   npx tsx testes/ncm-campo.ts
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chavePendenciaNfe, ncmDigitado } from '../../web/src/lib/cadastro-rapido-nfe.ts';
import { encerrar, secao, verifica } from './lib.js';

secao('NCM colado, com ou sem pontos, fica com os 8 dígitos');
const casos: [string, string][] = [
  ['8517.62.41', '85176241'],
  ['85176241', '85176241'],
  ['8517.62.41\n', '85176241'],
  [' 8517.62.41 ', '85176241'],
  ['NCM: 8517.62.41', '85176241'],
  ['8517 62 41', '85176241'],
  ['851762', '851762'],
  ['8517624199', '85176241'],
  ['', ''],
];
for (const [colado, esperado] of casos) {
  verifica(ncmDigitado(colado) === esperado, `colar ${JSON.stringify(colado)} → ${esperado || '(vazio)'}`, ncmDigitado(colado));
}

secao('O campo da tela não corta o texto em 8 caracteres antes de ler os dígitos');
const tela = fs.readFileSync(fileURLToPath(new URL('../../web/src/components/compartilhados/EmitirNfModal.tsx', import.meta.url)), 'utf8');
const ini = tela.indexOf('label="NCM (8 dígitos)"');
const fim = tela.indexOf('label="Unidade"', ini);
const campo = ini >= 0 && fim > ini ? tela.slice(ini, fim) : '';
verifica(campo.length > 0, 'o formulário de cadastro rápido tem o campo NCM');
verifica(!/maxLength=\{\s*8\s*\}/.test(campo), 'o campo NCM não tem maxLength 8', campo.match(/maxLength=\{[^}]+\}/)?.[0]);
verifica(campo.includes('onPaste') && campo.includes('aplicarNcm'), 'colar no campo passa pela normalização');
verifica(tela.includes('setNcm(ncmDigitado(bruto))'), 'a normalização fica com os dígitos, no máximo 8');

secao('A pendência fica presa à linha livre, não ao índice da lista');
const adaptador = { codigo: 'ITEM_SEM_PRODUTO', titulo: 'Item 1 ("adaptador tplink wifi 150mbps")', cadastroRapido: { tipo: 'VENDA', itemId: 10, descricao: 'adaptador tplink wifi 150mbps' } };
const licenca = { codigo: 'ITEM_SEM_PRODUTO', titulo: 'Item 6 ("licença Microsoft office")', cadastroRapido: { tipo: 'VENDA', itemId: 60, descricao: 'licença Microsoft office' } };
verifica(chavePendenciaNfe(adaptador, 0) !== chavePendenciaNfe(licenca, 1), 'duas linhas livres não compartilham o formulário');
verifica(chavePendenciaNfe(licenca, 1) === chavePendenciaNfe(licenca, 0), 'a mesma linha mantém a chave quando o índice muda (a de cima sumiu)');
verifica(chavePendenciaNfe(licenca, 0) !== `${licenca.codigo}:0`, 'a chave não é só o código mais a posição');

encerrar('NCM colado e linha do cadastro rápido');
