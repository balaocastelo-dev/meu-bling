/**
 * MURAL DE AVISOS DOS BOTS (só ADMIN na tela; bots publicam com chave de API).
 *
 *   POST   /api/v1/avisos-bots                  publica (chave com avisos_bots gravação, ou JWT ADMIN)
 *   GET    /api/v1/avisos-bots                  lista (chave com leitura, ou JWT ADMIN)
 *   POST   /api/v1/avisos-bots/:id/dispensar    dispensa só para o ADMIN logado (idempotente)
 *   POST   /api/v1/avisos-bots/dispensar-todos  dispensa os pendentes do ADMIN logado
 *   PATCH  /api/v1/avisos-bots/:id              arquiva ou reativa (só JWT ADMIN)
 *   DELETE /api/v1/avisos-bots/:id              arquiva (ativo=false), sem apagar o histórico
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AppError, Forbidden, NotFound } from '../../lib/errors.js';
import { auditar } from '../../lib/auditoria.js';
import { idDe } from '../comum/zod.js';

const NIVEIS = ['info', 'aviso', 'urgente'] as const;
type Nivel = (typeof NIVEIS)[number];
const PESO: Record<Nivel, number> = { urgente: 0, aviso: 1, info: 2 };

const selecao = {
  id: true,
  titulo: true,
  texto: true,
  nivel: true,
  origem: true,
  link: true,
  popup: true,
  ativo: true,
  expiraEm: true,
  criadoEm: true,
  atualizadoEm: true,
} as const;

type AvisoRow = {
  id: number;
  titulo: string;
  texto: string;
  nivel: string;
  origem: string;
  link: string | null;
  popup: boolean;
  ativo: boolean;
  expiraEm: Date | null;
  criadoEm: Date;
  atualizadoEm: Date;
  leituras?: { dispensadoEm: Date }[];
};

function vigente(a: { ativo: boolean; expiraEm: Date | null }, agora: Date) {
  return a.ativo && (!a.expiraEm || a.expiraEm.getTime() > agora.getTime());
}

function linkValido(s: string): boolean {
  if (!s || s.length > 500 || /\s/.test(s)) return false;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

const corpoCriar = z.object({
  titulo: z.string().trim().min(1, 'Escreva o título.').max(160, 'Título com no máximo 160 caracteres.'),
  texto: z.string().trim().min(1, 'Escreva o texto do aviso.').max(4000, 'Texto com no máximo 4000 caracteres.'),
  nivel: z.enum(NIVEIS).optional(),
  origem: z.string().trim().max(80, 'Origem com no máximo 80 caracteres.').optional().nullable(),
  link: z
    .string()
    .trim()
    .max(500)
    .optional()
    .nullable()
    .refine((v) => v == null || v === '' || linkValido(v), 'O link precisa ser http://, https:// ou um caminho começando com /.'),
  popup: z.boolean().optional(),
  expiraEm: z
    .string()
    .trim()
    .optional()
    .nullable()
    .refine((v) => v == null || v === '' || !Number.isNaN(Date.parse(v)), 'Data de expiração inválida. Use uma data ISO (ex.: 2026-12-31T23:59:00.000Z).'),
});

const corpoArquivar = z.object({
  ativo: z.boolean().optional(),
  popup: z.boolean().optional(),
});

function exigirTelaAdmin(req: FastifyRequest) {
  if (req.chaveApi) throw new Forbidden('Dispensar e arquivar aviso é só pelo login de administrador, na tela do sistema.');
  if (req.user?.perfil !== 'ADMIN') throw new Forbidden('O mural de avisos é só do administrador.');
}

/** Grava a dispensa uma vez. A segunda chamada devolve a mesma data, sem criar outra linha. */
async function dispensarPara(avisoId: number, usuarioId: number) {
  const ja = await prisma.avisoBotLeitura.findUnique({
    where: { avisoId_usuarioId: { avisoId, usuarioId } },
    select: { avisoId: true, usuarioId: true, dispensadoEm: true },
  });
  if (ja) return ja;
  try {
    return await prisma.avisoBotLeitura.create({
      data: { avisoId, usuarioId },
      select: { avisoId: true, usuarioId: true, dispensadoEm: true },
    });
  } catch (e: unknown) {
    const code = (e as { code?: string })?.code;
    if (code === 'P2002') {
      const deNovo = await prisma.avisoBotLeitura.findUnique({
        where: { avisoId_usuarioId: { avisoId, usuarioId } },
        select: { avisoId: true, usuarioId: true, dispensadoEm: true },
      });
      if (deNovo) return deNovo;
    }
    throw e;
  }
}

function montar(a: AvisoRow, agora: Date) {
  const leitura = a.leituras?.[0];
  return {
    id: a.id,
    titulo: a.titulo,
    texto: a.texto,
    nivel: a.nivel,
    origem: a.origem,
    link: a.link,
    popup: a.popup,
    ativo: a.ativo,
    expiraEm: a.expiraEm,
    criadoEm: a.criadoEm,
    atualizadoEm: a.atualizadoEm,
    dispensado: !!leitura,
    dispensadoEm: leitura?.dispensadoEm ?? null,
    expirado: !!a.expiraEm && a.expiraEm.getTime() <= agora.getTime(),
  };
}

function ordenar<T extends { nivel: string; criadoEm: Date }>(lista: T[]) {
  return [...lista].sort((a, b) => {
    const pa = PESO[a.nivel as Nivel] ?? 9;
    const pb = PESO[b.nivel as Nivel] ?? 9;
    if (pa !== pb) return pa - pb;
    return b.criadoEm.getTime() - a.criadoEm.getTime();
  });
}

export default async function avisosBotsRoutes(app: FastifyInstance) {
  app.get('/api/v1/avisos-bots', async (req) => {
    const q = z
      .object({
        historico: z.string().optional(),
        somentePendentes: z.string().optional(),
      })
      .parse(req.query);
    const historico = q.historico === '1' || q.historico === 'true';
    const somentePendentes = q.somentePendentes === '1' || q.somentePendentes === 'true';
    const agora = new Date();
    const onde = historico
      ? {}
      : {
          ativo: true,
          OR: [{ expiraEm: null }, { expiraEm: { gt: agora } }],
        };
    const linhas = await prisma.avisoBot.findMany({
      where: onde,
      orderBy: { criadoEm: 'desc' },
      take: historico ? 200 : 100,
      select: { ...selecao, leituras: { where: { usuarioId: req.user.id }, select: { dispensadoEm: true }, take: 1 } },
    });
    const todos = ordenar(linhas).map((a) => montar(a, agora));
    const pendentes = todos.filter((a) => vigente(a, agora) && !a.dispensado).length;
    const data = somentePendentes ? todos.filter((a) => !a.dispensado && vigente(a, agora)) : todos;
    return { data, pendentes };
  });

  app.post('/api/v1/avisos-bots', async (req, reply) => {
    const b = corpoCriar.parse(req.body ?? {});
    const expiraEm = b.expiraEm ? new Date(b.expiraEm) : null;
    const aviso = await prisma.avisoBot.create({
      data: {
        titulo: b.titulo,
        texto: b.texto,
        nivel: b.nivel ?? 'aviso',
        origem: b.origem?.trim() ? b.origem.trim() : 'Bot',
        link: b.link?.trim() ? b.link.trim() : null,
        popup: b.popup ?? true,
        expiraEm,
      },
      select: selecao,
    });
    await auditar(req, 'AvisoBot', aviso.id, 'CRIAR', { titulo: aviso.titulo, nivel: aviso.nivel, origem: aviso.origem });
    return reply.code(201).send({ ...aviso, dispensado: false, dispensadoEm: null, expirado: !!aviso.expiraEm && aviso.expiraEm.getTime() <= Date.now() });
  });

  app.post('/api/v1/avisos-bots/dispensar-todos', async (req) => {
    exigirTelaAdmin(req);
    const agora = new Date();
    const pendentes = await prisma.avisoBot.findMany({
      where: {
        ativo: true,
        popup: true,
        OR: [{ expiraEm: null }, { expiraEm: { gt: agora } }],
        leituras: { none: { usuarioId: req.user.id } },
      },
      select: { id: true },
      take: 200,
    });
    if (pendentes.length) {
      await prisma.avisoBotLeitura.createMany({
        data: pendentes.map((a) => ({ avisoId: a.id, usuarioId: req.user.id })),
      });
    }
    await auditar(req, 'AvisoBot', null, 'ACAO', { acao: 'dispensar-todos', quantidade: pendentes.length });
    return { ok: true, dispensados: pendentes.length };
  });

  app.post('/api/v1/avisos-bots/:id/dispensar', async (req) => {
    exigirTelaAdmin(req);
    const id = idDe(req);
    const aviso = await prisma.avisoBot.findUnique({ where: { id }, select: { id: true, titulo: true } });
    if (!aviso) throw new NotFound('Aviso');
    const leitura = await dispensarPara(id, req.user.id);
    if (!leitura) throw new AppError('Não foi possível registrar a dispensa.', 500, 'INTERNO');
    await auditar(req, 'AvisoBot', id, 'ACAO', { acao: 'dispensar', titulo: aviso.titulo });
    return { ok: true, avisoId: leitura.avisoId, usuarioId: leitura.usuarioId, dispensadoEm: leitura.dispensadoEm };
  });

  app.patch('/api/v1/avisos-bots/:id', async (req) => {
    exigirTelaAdmin(req);
    const id = idDe(req);
    const atual = await prisma.avisoBot.findUnique({ where: { id }, select: { id: true } });
    if (!atual) throw new NotFound('Aviso');
    const b = corpoArquivar.parse(req.body ?? {});
    if (b.ativo === undefined && b.popup === undefined) throw new AppError('Informe ativo ou popup.', 400, 'VALIDACAO');
    const aviso = await prisma.avisoBot.update({
      where: { id },
      data: { ...(b.ativo !== undefined ? { ativo: b.ativo } : {}), ...(b.popup !== undefined ? { popup: b.popup } : {}) },
      select: selecao,
    });
    await auditar(req, 'AvisoBot', id, 'ALTERAR', { ativo: aviso.ativo, popup: aviso.popup, titulo: aviso.titulo });
    return { ...aviso, dispensado: false, dispensadoEm: null, expirado: !!aviso.expiraEm && aviso.expiraEm.getTime() <= Date.now() };
  });

  app.delete('/api/v1/avisos-bots/:id', async (req) => {
    exigirTelaAdmin(req);
    const id = idDe(req);
    const atual = await prisma.avisoBot.findUnique({ where: { id }, select: { id: true, titulo: true, ativo: true } });
    if (!atual) throw new NotFound('Aviso');
    if (atual.ativo) {
      await prisma.avisoBot.update({ where: { id }, data: { ativo: false } });
      await auditar(req, 'AvisoBot', id, 'ALTERAR', { ativo: false, titulo: atual.titulo, acao: 'arquivar' });
    }
    return { ok: true, id, ativo: false };
  });
}
