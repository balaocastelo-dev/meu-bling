/**
 * DOCUMENTOS DA VENDA
 *   GET /api/v1/vendas/:id/documentos?formato=cupom|a4|garantia   HTML pronto para imprimir / salvar PDF
 *   GET /api/v1/vendas/:id/documentos/resumo                      o que a venda tem (certificados, licenças, NF)
 *   PUT /api/v1/vendas/:id/documentos/garantia                    grava o prazo (3/6/12) confirmado pelo vendedor
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { carregarContexto } from './dados.js';
import { responderHtml } from '../comum/html.js';
import { htmlDocumento } from './render.js';
import { prisma } from '../../lib/prisma.js';
import { auditar } from '../../lib/auditoria.js';
import { unidadeDaGarantia } from './classificar.js';
import { CHAVE_GARANTIA_PADRAO, GARANTIA_PADRAO_MESES, prazoSalvo, type PrazoGarantia } from './prazo.js';
import { carregarVenda } from '../vendas/service.js';
import { gravarPdfVenda } from '../vendas/pdf.js';

const idDe = (req: any) => {
  const id = Number(req.params?.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('ID inválido.', 400, 'ID_INVALIDO');
  return id;
};

async function lerPadraoMeses() {
  const c = await prisma.configuracao.findUnique({ where: { chave: CHAVE_GARANTIA_PADRAO } }).catch(() => null);
  const n = Number(c?.valor);
  return Number.isInteger(n) && n >= 1 && n <= 120 ? n : GARANTIA_PADRAO_MESES;
}

function prazoDoBody(i: { meses?: 3 | 6 | 12; valor?: number; unidade?: 'MESES' | 'DIAS' }): PrazoGarantia {
  if (i.valor !== undefined && i.unidade) {
    const p = prazoSalvo(i.valor, i.unidade);
    if (!p) throw new AppError('Prazo de garantia inválido. Use meses (1 a 120) ou dias (1 a 3650).', 422, 'GARANTIA');
    return p;
  }
  return { valor: i.meses as 3 | 6 | 12, unidade: 'MESES' };
}

function dadosPrazo(p: PrazoGarantia) {
  return { garantiaValor: p.valor, garantiaUnidade: p.unidade, garantiaMeses: p.unidade === 'MESES' ? p.valor : null };
}

const prazoLivre = z
  .object({
    valor: z.coerce.number().int().positive(),
    unidade: z.enum(['MESES', 'DIAS']),
  })
  .superRefine((p, ctx) => {
    const max = p.unidade === 'MESES' ? 120 : 3650;
    if (p.valor > max) ctx.addIssue({ code: 'custom', message: `Prazo máximo: ${max} ${p.unidade === 'MESES' ? 'meses' : 'dias'}.` });
  });

export default async function documentosRoutes(app: FastifyInstance) {
  app.get('/api/v1/vendas/garantia-padrao', async () => ({ meses: await lerPadraoMeses() }));

  app.put('/api/v1/vendas/garantia-padrao', { preHandler: app.exigirPerfil('ADMIN', 'GERENTE') }, async (req) => {
    const body = z.object({ meses: z.coerce.number().int().min(1).max(120) }).parse(req.body);
    const valor = String(body.meses);
    await prisma.configuracao.upsert({ where: { chave: CHAVE_GARANTIA_PADRAO }, create: { chave: CHAVE_GARANTIA_PADRAO, valor }, update: { valor } });
    await auditar(req, 'Configuracao', null, 'ALTERAR', { chave: CHAVE_GARANTIA_PADRAO, meses: body.meses });
    return { meses: body.meses };
  });

  app.get('/api/v1/vendas/:id/documentos', async (req, reply) => {
    const q = z.object({ formato: z.enum(['cupom', 'a4', 'garantia']).default('a4') }).parse(req.query);
    const c = await carregarContexto(idDe(req));
    return responderHtml(reply, htmlDocumento(c, q.formato));
  });

  app.get('/api/v1/vendas/:id/documentos/resumo', async (req) => {
    const c = await carregarContexto(idDe(req));
    return {
      certificados: c.certificados.map((i) => ({
        itemId: i.id,
        descricao: i.descricao,
        tipo: i.tipo,
        seminovo: i.seminovo,
        garantia: i.garantia.texto,
        /** prazo em meses que vai sair no certificado agora (escolhido ou automático) */
        garantiaMeses: i.garantia.meses,
        garantiaValor: i.garantia.meses ?? i.garantia.dias,
        garantiaUnidade: unidadeDaGarantia(i.garantia),
        /** true = alguém já confirmou este prazo; false = ainda é o automático */
        garantiaEscolhida: !!i.garantia.escolhido,
        validaAte: i.garantia.validaAte,
        quantidade: i.quantidade,
      })),
      temGarantia: c.temGarantia,
      /** kit de garantia (certificados + termo + licenças): só quando tem aparelho com certificado */
      temKit: c.certificados.length > 0,
      temLicenca: c.temLicenca,
      nota: c.venda.nota ? { id: c.venda.nota.id, numero: c.venda.nota.numero, situacao: c.venda.nota.situacao } : null,
    };
  });

  /**
   * Grava o prazo de garantia de uma venda já emitida e regera o PDF.
   * O certificado é montado na hora, já com o prazo novo.
   *
   * `geral` vale para a venda e para os itens que não vierem em `itens`.
   * Cada item aceita o atalho `meses` (3, 6 ou 12) ou o campo livre `valor` + `unidade` (MESES ou DIAS).
   * Funciona mesmo com estoque e contas já lançados: só mexe no prazo.
   */
  app.put('/api/v1/vendas/:id/documentos/garantia', async (req) => {
    const vendaId = idDe(req);
    const itemPrazo = z
      .object({
        itemId: z.coerce.number().int().positive(),
        meses: z.union([z.literal(3), z.literal(6), z.literal(12)]).optional(),
        valor: z.coerce.number().int().positive().optional(),
        unidade: z.enum(['MESES', 'DIAS']).optional(),
      })
      .superRefine((i, ctx) => {
        const livre = i.valor !== undefined || i.unidade !== undefined;
        if (!i.meses && !livre) ctx.addIssue({ code: 'custom', message: 'Informe o prazo.' });
        if (livre && (i.valor === undefined || !i.unidade)) ctx.addIssue({ code: 'custom', message: 'Informe o valor e se é em meses ou dias.' });
        if (i.valor !== undefined && i.unidade) {
          const max = i.unidade === 'MESES' ? 120 : 3650;
          if (i.valor > max) ctx.addIssue({ code: 'custom', message: `Prazo máximo: ${max} ${i.unidade === 'MESES' ? 'meses' : 'dias'}.` });
        }
      });
    const body = z
      .object({
        geral: prazoLivre.nullable().optional(),
        itens: z.array(itemPrazo).max(50).optional(),
      })
      .refine((b) => !!b.geral || (b.itens && b.itens.length > 0), 'Informe o prazo geral ou o de um item.')
      .parse(req.body);

    const venda = await prisma.venda.findUnique({ where: { id: vendaId }, select: { id: true } });
    if (!venda) throw new AppError('Venda não encontrada.', 404, 'NAO_ENCONTRADA');
    const ids = (await prisma.vendaItem.findMany({ where: { vendaId }, select: { id: true } })).map((i) => i.id);
    const daVenda = new Set(ids);
    const invalidos = (body.itens || []).filter((i) => !daVenda.has(i.itemId));
    if (invalidos.length) throw new AppError('Item que não é desta venda.', 422, 'ITEM_DE_OUTRA_VENDA');

    const geral = body.geral ? prazoDoBody(body.geral) : null;
    const porItem = new Map((body.itens || []).map((i) => [i.itemId, prazoDoBody(i)]));
    await prisma.$transaction(async (tx) => {
      if (geral) await tx.venda.update({ where: { id: vendaId }, data: { garantiaValor: geral.valor, garantiaUnidade: geral.unidade } });
      const alvos = body.itens?.length && !geral ? [...porItem.keys()] : ids;
      for (const itemId of alvos) {
        const prazo = porItem.get(itemId) || geral;
        if (!prazo) continue;
        await tx.vendaItem.update({ where: { id: itemId }, data: dadosPrazo(prazo) });
      }
    });
    await auditar(req, 'Venda', vendaId, 'ACAO', { acao: 'garantia-confirmada', geral: body.geral ?? null, itens: body.itens ?? [] });
    let pdfAtualizado = false;
    try {
      await gravarPdfVenda(await carregarVenda(prisma, vendaId));
      pdfAtualizado = true;
    } catch {
      pdfAtualizado = false;
    }
    const c = await carregarContexto(vendaId);
    return {
      pdfAtualizado,
      certificados: c.certificados.map((i) => ({ itemId: i.id, descricao: i.descricao, garantia: i.garantia.texto, validaAte: i.garantia.validaAte })),
      itens: c.itens.map((i) => ({ itemId: i.id, descricao: i.descricao, garantia: i.garantia.texto, validaAte: i.garantia.validaAte })),
    };
  });
}
