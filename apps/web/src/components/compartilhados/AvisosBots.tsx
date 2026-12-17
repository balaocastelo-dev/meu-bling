/**
 * MURAL DE AVISOS DOS BOTS (só ADMIN).
 *   <PopupAvisosBots />   abre sozinho no sistema quando há aviso com pop-up ainda não dispensado
 *   <SinoAvisosBots />    botão no topo com a quantidade de não lidos
 *   <CardAvisosBots />    card do dashboard para rever pendentes e dispensados
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Check, ExternalLink, Megaphone } from 'lucide-react';
import { toast } from 'sonner';
import { api, mensagemErro } from '@/lib/api';
import { dataHora } from '@/lib/format';
import { useAuth } from '@/stores/auth';
import { Badge, Button, Modal } from '@/components/ui';

export type NivelAviso = 'info' | 'aviso' | 'urgente';

export interface AvisoBot {
  id: number;
  titulo: string;
  texto: string;
  nivel: NivelAviso | string;
  origem: string;
  link: string | null;
  popup: boolean;
  ativo: boolean;
  expiraEm: string | null;
  criadoEm: string;
  atualizadoEm: string;
  dispensado: boolean;
  dispensadoEm: string | null;
  expirado?: boolean;
}

interface RespostaAvisos {
  data: AvisoBot[];
  pendentes: number;
}

const CHAVE = ['avisos-bots'] as const;

const NIVEL: Record<string, { rotulo: string; tom: 'vermelho' | 'amarelo' | 'azul' }> = {
  urgente: { rotulo: 'Urgente', tom: 'vermelho' },
  aviso: { rotulo: 'Aviso', tom: 'amarelo' },
  info: { rotulo: 'Informação', tom: 'azul' },
};

function nivelDe(n: string) {
  return NIVEL[n] ?? NIVEL.aviso;
}

function useEhAdmin() {
  return useAuth((s) => s.usuario?.perfil === 'ADMIN');
}

export function useAvisosBots(ativo = true) {
  const ehAdmin = useEhAdmin();
  return useQuery({
    queryKey: CHAVE,
    queryFn: () => api.get<RespostaAvisos>('/avisos-bots'),
    enabled: !!ehAdmin && ativo,
    refetchInterval: 60_000,
  });
}

function invalidar(qc: ReturnType<typeof useQueryClient>) {
  return qc.invalidateQueries({ queryKey: CHAVE });
}

function LinkAviso({ link, tamanho = 'sm' }: { link: string; tamanho?: 'sm' | 'md' }) {
  const classe = 'inline-flex items-center gap-1.5';
  const rotulo = <><ExternalLink className="h-3.5 w-3.5" /> Abrir link</>;
  if (/^https?:\/\//i.test(link)) {
    return (
      <Button tamanho={tamanho} variante="secundario" className={classe} onClick={() => window.open(link, '_blank', 'noopener,noreferrer')}>
        {rotulo}
      </Button>
    );
  }
  if (link.startsWith('/') && !link.startsWith('//')) {
    return (
      <Link to={link} className={clsx(classe, 'h-8 rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-700 shadow-xs hover:bg-slate-50')}>
        {rotulo}
      </Link>
    );
  }
  return null;
}

function CabecalhoAviso({ aviso }: { aviso: AvisoBot }) {
  const n = nivelDe(aviso.nivel);
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <Badge tom={n.tom}>{n.rotulo}</Badge>
      <span className="font-medium text-slate-600">{aviso.origem || 'Bot'}</span>
      <span className="text-slate-400">{dataHora(aviso.criadoEm)}</span>
      {aviso.dispensado && <Badge tom="cinza">Dispensado</Badge>}
      {!aviso.ativo && <Badge tom="cinza">Arquivado</Badge>}
      {aviso.expirado && <Badge tom="cinza">Expirado</Badge>}
    </div>
  );
}

export function PopupAvisosBots() {
  const ehAdmin = useEhAdmin();
  const { data } = useAvisosBots(ehAdmin);
  const qc = useQueryClient();
  const [adiado, setAdiado] = useState(false);
  const fila = (data?.data ?? []).filter((a) => a.popup && !a.dispensado && a.ativo && !a.expirado);
  const atual = fila[0];

  const dispensar = useMutation({
    mutationFn: (id: number) => api.post(`/avisos-bots/${id}/dispensar`),
    onSuccess: () => invalidar(qc),
    onError: (e) => toast.error(mensagemErro(e)),
  });
  const dispensarTodos = useMutation({
    mutationFn: () => api.post<{ dispensados: number }>('/avisos-bots/dispensar-todos'),
    onSuccess: (r) => {
      setAdiado(true);
      invalidar(qc);
      toast.success(r.dispensados > 1 ? `${r.dispensados} avisos dispensados.` : 'Aviso dispensado.');
    },
    onError: (e) => toast.error(mensagemErro(e)),
  });

  if (!ehAdmin || adiado || !atual) return null;
  const ocupado = dispensar.isPending || dispensarTodos.isPending;

  return (
    <Modal
      aberto
      tamanho="md"
      onFechar={() => setAdiado(true)}
      titulo="Aviso dos bots"
      descricao={fila.length > 1 ? `${fila.length} avisos aguardando você` : 'Um aviso novo para o administrador'}
      rodape={
        <>
          {atual.link && <LinkAviso link={atual.link} />}
          {fila.length > 1 && (
            <Button variante="secundario" disabled={ocupado} carregando={dispensarTodos.isPending} onClick={() => dispensarTodos.mutate()}>
              Dispensar todos
            </Button>
          )}
          <Button data-testid="dispensar-aviso" variante="primario" icone={<Check className="h-4 w-4" />} disabled={ocupado} carregando={dispensar.isPending} onClick={() => dispensar.mutate(atual.id)}>
            Entendi / Dispensar
          </Button>
        </>
      }
    >
      <div data-testid="popup-avisos-bots" className="space-y-3">
        <CabecalhoAviso aviso={atual} />
        <h3 className="text-lg font-semibold text-slate-900">{atual.titulo}</h3>
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-700">{atual.texto}</p>
        {fila.length > 1 && <p className="text-xs text-slate-400">1 de {fila.length} · o próximo abre depois deste.</p>}
      </div>
    </Modal>
  );
}

function ListaMural({ avisos, onDispensar }: { avisos: AvisoBot[]; onDispensar: (id: number) => void }) {
  if (!avisos.length) {
    return <p className="py-6 text-center text-sm text-slate-500">Nenhum aviso dos bots por aqui.</p>;
  }
  return (
    <ul className="divide-y divide-slate-100">
      {avisos.map((a) => (
        <li key={a.id} className="space-y-1.5 py-3">
          <CabecalhoAviso aviso={a} />
          <p className="text-sm font-semibold text-slate-900">{a.titulo}</p>
          <p className="whitespace-pre-wrap break-words text-sm text-slate-600">{a.texto}</p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {a.link && <LinkAviso link={a.link} tamanho="sm" />}
            {!a.dispensado && a.ativo && !a.expirado && (
              <Button tamanho="sm" variante="secundario" onClick={() => onDispensar(a.id)}>Entendi / Dispensar</Button>
            )}
            {a.dispensado && a.dispensadoEm && <span className="text-[11px] text-slate-400">Dispensado em {dataHora(a.dispensadoEm)}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function MuralAvisosBots({ aberto, onFechar }: { aberto: boolean; onFechar: () => void }) {
  const ehAdmin = useEhAdmin();
  const qc = useQueryClient();
  const [historico, setHistorico] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: [...CHAVE, historico ? 'historico' : 'atuais'],
    queryFn: () => api.get<RespostaAvisos>('/avisos-bots', historico ? { historico: 1 } : undefined),
    enabled: !!ehAdmin && aberto,
  });
  const dispensar = useMutation({
    mutationFn: (id: number) => api.post(`/avisos-bots/${id}/dispensar`),
    onSuccess: () => {
      invalidar(qc);
      toast.success('Aviso dispensado para você. Ele continua no mural.');
    },
    onError: (e) => toast.error(mensagemErro(e)),
  });

  return (
    <Modal
      aberto={aberto}
      tamanho="lg"
      onFechar={onFechar}
      titulo="Mural de avisos"
      descricao="Avisos enviados pelos bots. Dispensar tira o pop-up só da sua conta."
      rodape={
        <Button variante="secundario" onClick={() => setHistorico((h) => !h)}>
          {historico ? 'Ver só os atuais' : 'Ver arquivados e expirados'}
        </Button>
      }
    >
      <div data-testid="mural-avisos-bots">
        {isLoading ? <p className="py-6 text-center text-sm text-slate-400">Carregando…</p> : <ListaMural avisos={data?.data ?? []} onDispensar={(id) => dispensar.mutate(id)} />}
      </div>
    </Modal>
  );
}

export function SinoAvisosBots() {
  const ehAdmin = useEhAdmin();
  const { data } = useAvisosBots(ehAdmin);
  const [aberto, setAberto] = useState(false);
  if (!ehAdmin) return null;
  const n = data?.pendentes ?? 0;
  return (
    <>
      <button
        type="button"
        data-testid="sino-avisos-bots"
        onClick={() => setAberto(true)}
        aria-label={n ? `Mural de avisos: ${n} não ${n === 1 ? 'lido' : 'lidos'}` : 'Mural de avisos'}
        title="Mural de avisos"
        className="relative inline-flex h-10 w-10 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-100 sm:h-9 sm:w-9"
      >
        <Megaphone className="h-5 w-5" />
        {n > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-bold text-white ring-2 ring-white num">{n > 99 ? '99+' : n}</span>
        )}
      </button>
      <MuralAvisosBots aberto={aberto} onFechar={() => setAberto(false)} />
    </>
  );
}

export function CardAvisosBots({ className }: { className?: string }) {
  const ehAdmin = useEhAdmin();
  const { data } = useAvisosBots(ehAdmin);
  const [aberto, setAberto] = useState(false);
  if (!ehAdmin) return null;
  const lista = data?.data ?? [];
  const n = data?.pendentes ?? 0;
  const recentes = lista.slice(0, 3);
  return (
    <>
      <div data-testid="card-avisos-bots" className={clsx('overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card', className)}>
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-4 py-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-50 text-amber-700">
            <Megaphone className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-slate-900">Mural de avisos</p>
            <p className="text-xs text-slate-500">{n ? `${n} não ${n === 1 ? 'lido' : 'lidos'}` : 'Nenhum aviso pendente'}</p>
          </div>
          <Button tamanho="sm" variante="secundario" onClick={() => setAberto(true)}>Ver mural</Button>
        </div>
        {recentes.length ? (
          <ul className="divide-y divide-slate-100">
            {recentes.map((a) => {
              const nivel = nivelDe(a.nivel);
              return (
                <li key={a.id} className="flex items-start gap-2 px-4 py-2.5">
                  <Badge tom={nivel.tom} className="mt-0.5">{nivel.rotulo}</Badge>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-800">{a.titulo}</p>
                    <p className="truncate text-xs text-slate-400">{a.origem} · {dataHora(a.criadoEm)}{a.dispensado ? ' · dispensado' : ''}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-slate-500">Quando um bot publicar um aviso, ele aparece aqui e, se for pop-up, abre ao entrar no sistema.</p>
        )}
      </div>
      <MuralAvisosBots aberto={aberto} onFechar={() => setAberto(false)} />
    </>
  );
}
