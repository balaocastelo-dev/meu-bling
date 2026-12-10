/**
 * Tela de emissão: cadastro rápido da linha livre.
 *
 * 1. O aviso de "licença Microsoft office" (item 6) não pode abrir o formulário
 *    preenchido com outra linha (adaptador). O produto cadastrado grava nessa
 *    mesma linha. Isso quebra quando o checklist atualiza e o React reaproveita
 *    o formulário pela posição na lista.
 * 2. Colar o NCM com pontos (8517.62.41) ou só os dígitos mantém os 8.
 *
 * Não transmite NF e não mexe em certificado.
 *   npx tsx testes/cadastro-rapido-nfe.ts http://127.0.0.1:3333
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Locator, type Page } from 'playwright';
import { clienteCompleto, encerrar, entrar, falhar, hoje, secao, SUF, verifica } from './lib.js';

const RAIZ = (process.argv[2] || 'http://127.0.0.1:3333').replace(/\/$/, '');
const DESC_ADAPTADOR = `adaptador tplink wifi 150mbps ${SUF}`;
const DESC_LICENCA = `licença Microsoft office ${SUF}`;
const NCM = '85176241';

async function entrarNoSistema(page: Page) {
  let corpo: { token?: string; usuario?: unknown } | null = null;
  for (let i = 0; i < 4; i++) {
    const r = await page.request.post(`${RAIZ}/api/v1/auth/login`, { data: { email: 'admin@balao.info', senha: 'admin123' } });
    if (r.status() === 429) {
      const espera = Number(r.headers()['retry-after'] || 15);
      await page.waitForTimeout((Math.min(espera, 30) + 1) * 1000);
      continue;
    }
    if (r.status() !== 200) throw new Error(`login da tela → ${r.status()}`);
    corpo = await r.json();
    break;
  }
  if (!corpo?.token) throw new Error('login da tela não devolveu token');
  await page.goto(`${RAIZ}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((dados) => {
    localStorage.setItem('meu-bling-auth', JSON.stringify({ state: { token: dados.token, usuario: dados.usuario }, version: 0 }));
  }, corpo);
  await page.goto(`${RAIZ}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 20000 });
}

function cardDa(dialog: Locator, descricao: string) {
  return dialog.locator('div.border-red-200').filter({ hasText: descricao }).first();
}

/** Cola como a pessoa faz (Ctrl+V). fill() não passa pelo limite do campo e esconderia o bug. */
async function colar(page: Page, campo: Locator, texto: string) {
  await campo.click();
  await page.keyboard.press('Control+A');
  const gravou = await page.evaluate(async (t) => {
    try {
      await navigator.clipboard.writeText(t);
      return true;
    } catch {
      return false;
    }
  }, texto);
  if (gravou) {
    await page.keyboard.press('Control+V');
  } else {
    await campo.evaluate((el, t) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', t);
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      const seguiu = el.dispatchEvent(ev);
      if (seguiu) {
        const ini = (el as HTMLInputElement).selectionStart ?? 0;
        const fim = (el as HTMLInputElement).selectionEnd ?? ini;
        const max = (el as HTMLInputElement).maxLength;
        const bruto = ((el as HTMLInputElement).value.slice(0, ini) + t + (el as HTMLInputElement).value.slice(fim));
        const cortado = max > 0 ? bruto.slice(0, max) : bruto;
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        proto?.set?.call(el, cortado);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, texto);
  }
  await page.waitForTimeout(250);
}

async function abrirFormulario(card: Locator) {
  const nome = card.getByLabel('Nome do produto');
  if (await nome.count()) return nome;
  await card.getByRole('button', { name: 'Cadastrar produto aqui' }).click();
  await nome.waitFor({ state: 'visible', timeout: 5000 });
  return nome;
}

async function main() {
  const adm = await entrar('admin@balao.info', 'admin123');
  const mouse = await adm.post('/produtos', { nome: `Mouse cadastro rapido ${SUF}`, preco: 40, ncm: '84716053', controlaEstoque: false }, 201);
  await adm.post(`/produtos/${mouse.id}/confirmar-ncm`, { ncm: '84716053' }, 200);
  const cli = await adm.post('/contatos', clienteCompleto(`Cliente NF rapida ${SUF}`), 201);
  const venda = await adm.post('/vendas', {
    contatoId: cli.id,
    data: hoje(),
    itens: [
      { descricao: DESC_ADAPTADOR, quantidade: 1, valorUnitario: 80 },
      { produtoId: mouse.id, quantidade: 1, valorUnitario: 40 },
      { produtoId: mouse.id, quantidade: 1, valorUnitario: 40 },
      { produtoId: mouse.id, quantidade: 1, valorUnitario: 40 },
      { produtoId: mouse.id, quantidade: 1, valorUnitario: 40 },
      { descricao: DESC_LICENCA, quantidade: 1, valorUnitario: 150 },
    ],
    parcelas: [],
  }, 201);

  secao('O checklist amarra o cadastro rápido à linha do aviso');
  const det = await adm.get(`/vendas/${venda.id}`);
  const itens = (det.itens as { id: number; descricao: string; produtoId: number | null; ordem: number }[]).slice().sort((a, b) => a.ordem - b.ordem);
  const itemAdaptador = itens.find((i) => i.descricao === DESC_ADAPTADOR);
  const itemLicenca = itens.find((i) => i.descricao === DESC_LICENCA);
  verifica(itens.length === 6 && itemLicenca && itens[5]?.id === itemLicenca.id, 'a licença é o item 6 da venda', itens.map((i) => i.descricao));
  verifica(!!itemAdaptador && itemAdaptador.produtoId == null && itemLicenca?.produtoId == null, 'as duas linhas nascem sem produto');

  const chk = await adm.get(`/vendas/${venda.id}/nfe/verificar?modelo=55`);
  const livres = (chk.pendencias as { codigo: string; titulo: string; cadastroRapido?: { itemId: number; descricao: string } }[]).filter((p) => p.codigo === 'ITEM_SEM_PRODUTO');
  const pendLicenca = livres.find((p) => p.cadastroRapido?.descricao === DESC_LICENCA);
  const pendAdaptador = livres.find((p) => p.cadastroRapido?.descricao === DESC_ADAPTADOR);
  verifica(!!pendLicenca && pendLicenca.titulo.includes(DESC_LICENCA) && pendLicenca.cadastroRapido?.itemId === itemLicenca?.id, 'aviso do item 6 e o cadastro rápido são a licença', pendLicenca);
  verifica(!!pendAdaptador && pendAdaptador.titulo.includes(DESC_ADAPTADOR) && pendAdaptador.cadastroRapido?.itemId === itemAdaptador?.id, 'aviso do adaptador e o cadastro rápido são o adaptador', pendAdaptador);
  verifica(pendLicenca?.cadastroRapido?.itemId !== pendAdaptador?.cadastroRapido?.itemId, 'cada formulário aponta para um item diferente');

  const browser = await chromium.launch();
  const page = await (await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  })).newPage();
  try {
    await entrarNoSistema(page);
    await page.goto(`${RAIZ}/vendas/${venda.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: 'NF-e' }).click();
    await page.getByRole('button', { name: 'Gerar NF-e' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(DESC_LICENCA).first().waitFor({ timeout: 15000 });
    await dialog.getByText(DESC_ADAPTADOR).first().waitFor({ timeout: 5000 });

    secao('Depois que a lista muda, o formulário continua o da linha do aviso');
    // o formulário do adaptador monta primeiro; ao vinculá-lo, a licença ocupa o lugar dele na lista
    const produtoIgual = await adm.post('/produtos', { nome: DESC_ADAPTADOR, preco: 80, ncm: NCM, controlaEstoque: false }, 201);
    await dialog.getByRole('button', { name: 'Verificar de novo' }).click();
    const fim = Date.now() + 10000;
    let sumiu = false;
    while (Date.now() < fim) {
      if ((await dialog.getByText(DESC_ADAPTADOR).count()) === 0) {
        sumiu = true;
        break;
      }
      await page.waitForTimeout(200);
    }
    verifica(sumiu, 'a linha do adaptador saiu da lista (foi vinculada ao produto de mesmo nome)');

    const card = cardDa(dialog, DESC_LICENCA);
    const nome = await abrirFormulario(card);
    const nomeTela = await nome.inputValue();
    const descricaoDoForm = await card.locator('[data-cadastro-descricao]').getAttribute('data-cadastro-descricao');
    const itemDoForm = await card.locator('[data-cadastro-item]').getAttribute('data-cadastro-item');
    verifica(nomeTela === DESC_LICENCA, 'o campo Nome vem com a licença do aviso, não com o adaptador', nomeTela);
    verifica(descricaoDoForm === DESC_LICENCA && itemDoForm === String(itemLicenca?.id), 'o formulário está amarrado ao item 6', { descricaoDoForm, itemDoForm, itemLicenca: itemLicenca?.id });

    const prints = process.env.PRINTS_NFE;
    if (prints) {
      fs.mkdirSync(prints, { recursive: true });
      await card.screenshot({ path: path.join(prints, 'cadastro-rapido-nome-da-linha.png') });
    }

    secao('Colar NCM com pontos ou sem mantém os 8 dígitos');
    const campoNcm = card.getByLabel('NCM (8 dígitos)');
    const max = await campoNcm.evaluate((el) => (el as HTMLInputElement).maxLength);
    verifica(max < 0 || max > 10, 'o campo não corta o texto colado em 8 caracteres', max);

    await colar(page, campoNcm, '8517.62.41');
    const comPontos = await campoNcm.inputValue();
    verifica(comPontos === NCM, 'colar 8517.62.41 fica 85176241 (não come os 2 últimos)', comPontos);

    await colar(page, campoNcm, '85176241');
    const semPontos = await campoNcm.inputValue();
    verifica(semPontos === NCM, 'colar 85176241 continua com os 8 dígitos', semPontos);

    if (prints) await card.screenshot({ path: path.join(prints, 'cadastro-rapido-ncm-8-digitos.png') });

    secao('Cadastrar grava o produto na linha da licença');
    await card.getByRole('button', { name: 'Cadastrar e vincular' }).click();
    const fimSalvar = Date.now() + 10000;
    let ligou = false;
    let itemDepois: { produtoId: number | null } | undefined;
    while (Date.now() < fimSalvar) {
      const d2 = await adm.get(`/vendas/${venda.id}`);
      itemDepois = (d2.itens as { id: number; produtoId: number | null }[]).find((i) => i.id === itemLicenca?.id);
      if (itemDepois?.produtoId) {
        ligou = true;
        break;
      }
      await page.waitForTimeout(300);
    }
    verifica(ligou && itemDepois?.produtoId && itemDepois.produtoId !== produtoIgual.id, 'a licença foi vinculada a um produto novo, não ao adaptador', itemDepois);
    const criado = itemDepois?.produtoId ? await adm.get(`/produtos/${itemDepois.produtoId}`) : null;
    verifica(criado?.nome === DESC_LICENCA && criado?.ncm === NCM, 'o produto gravado tem o nome da licença e o NCM de 8 dígitos', { nome: criado?.nome, ncm: criado?.ncm });
    const d3 = await adm.get(`/vendas/${venda.id}`);
    const adaptadorDepois = (d3.itens as { id: number; produtoId: number | null }[]).find((i) => i.id === itemAdaptador?.id);
    verifica(adaptadorDepois?.produtoId === produtoIgual.id, 'o adaptador continua no produto dele, não no da licença', adaptadorDepois);
  } finally {
    await browser.close();
  }
  encerrar('Cadastro rápido da NF');
}

main().catch((e) => {
  falhar(String(e?.stack || e?.message || e));
  encerrar('Cadastro rápido da NF');
});
