import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { api, mensagemErro } from '@/lib/api';
import { Badge, Button, DateInput, Modal } from '@/components/ui';
import { data, hoje, moeda } from '@/lib/format';
import type { BaixaBling, BlingStatus, BlingSyncContasStatus } from '@/types';

/** Primeiro dia de três meses atrás: cobre as contas atrasadas que ainda podem estar abertas aqui. */
function inicioPadrao() {
  const d = new Date();
  d.setMonth(d.getMonth() - 3, 1);
  return d.toISOString().slice(0, 10);
}

interface Props {
  aberto: boolean;
  onFechar: () => void;
  onAplicado: () => void;
}

/**
 * Conferir com o Bling: lê as contas a pagar do Bling no período e mostra as que estão
 * pagas lá e em aberto aqui. "Dar baixa" grava a situação, o valor pago e a data do Bling.
 * Não cria conta nova, não mexe em valor/vencimento e não lança pagamento antigo no caixa.
 */
export function ConferirBlingModal({ aberto, onFechar, onAplicado }: Props) {
  const [de, setDe] = useState(inicioPadrao());
  const [ate, setAte] = useState(hoje());
  const [acompanhando, setAcompanhando] = useState(false);

  const { data: status } = useQuery({ queryKey: ['bling-status'], queryFn: () => api.get<BlingStatus>('/bling/status'), enabled: aberto });
  const { data: sync, refetch } = useQuery({
    queryKey: ['bling-contas-pagar', 'baixas'],
    queryFn: () => api.get<BlingSyncContasStatus>('/bling/contas-pagar/sincronizar/status'),
    enabled: aberto,
    refetchInterval: (q) => (q.state.data?.emAndamento || acompanhando ? 2000 : false),
  });

  useEffect(() => {
    if (acompanhando && sync && !sync.emAndamento && sync.finalizadoEm) {
      setAcompanhando(false);
      if (sync.relatorio?.gravado) {
        toast.success(`${sync.relatorio.baixas?.length ?? 0} contas baixadas com os dados do Bling.`);
        onAplicado();
      }
    }
  }, [acompanhando, sync, onAplicado]);

  const iniciar = useMutation({
    mutationFn: (modo: 'previa' | 'aplicar') => api.post('/bling/contas-pagar/sincronizar', { modo, dataInicial: de, dataFinal: ate, somenteBaixas: true }),
    onSuccess: () => {
      setAcompanhando(true);
      refetch();
    },
    onError: (e) => toast.error(mensagemErro(e)),
  });

  const r = sync?.relatorio && sync.relatorio.somenteBaixas ? sync.relatorio : null;
  const baixas: BaixaBling[] = r?.baixas ?? [];
  const ignoradas: BaixaBling[] = r?.baixasIgnoradas ?? [];
  const total = useMemo(() => baixas.reduce((s, b) => s + b.valorPagoBling, 0), [baixas]);
  const ocupado = !!sync?.emAndamento || iniciar.isPending;

  return (
    <Modal
      aberto={aberto}
      onFechar={onFechar}
      tamanho="xl"
      titulo="Conferir com o Bling"
      descricao="Compara as contas a pagar do período com o Bling. As que estão pagas no Bling e em aberto aqui recebem a baixa com a data e o valor do Bling. Nada é criado e nada entra no caixa."
      rodape={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variante="secundario" onClick={onFechar}>Fechar</Button>
          <Button variante="secundario" disabled={!status?.conectado || ocupado} onClick={() => iniciar.mutate('previa')}>Conferir (não grava)</Button>
          <Button
            variante="sucesso"
            disabled={!status?.conectado || ocupado || !r || r.gravado || baixas.length === 0}
            onClick={() => iniciar.mutate('aplicar')}
            title="Lê o Bling de novo e grava as baixas"
          >
            Dar baixa em {baixas.length} conta{baixas.length === 1 ? '' : 's'}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {status && !status.conectado && (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            O meu-bling não está conectado ao Bling. Um administrador conecta em <Link className="underline" to="/configuracoes/bling">Configurações → Migração do Bling</Link>.
          </p>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <DateInput label="De" value={de} onChange={setDe} className="w-44" />
          <DateInput label="Até" value={ate} onChange={setAte} className="w-44" />
          <p className="pb-2 text-[11px] text-slate-400">Pega as contas com emissão, vencimento ou pagamento no período.</p>
        </div>
        {sync?.emAndamento && (
          <p className="inline-flex items-center gap-1 text-xs text-slate-600">
            <Loader2 className="h-3 w-3 animate-spin" /> {sync.progresso?.fase ?? 'Lendo o Bling…'}
            {sync.progresso?.total ? ` (${sync.progresso.feitos}/${sync.progresso.total})` : ''}
          </p>
        )}
        {sync?.erro && !sync.emAndamento && <p className="text-sm text-red-600">{sync.erro}</p>}
        {r?.interrompido && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">O Bling parou de responder na página {r.interrompido.pagina}: {r.interrompido.motivo}</p>}
        {r && !sync?.emAndamento && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tom={r.gravado ? 'verde' : 'amarelo'}>{r.gravado ? 'Baixas gravadas' : 'Conferência — nada gravado'}</Badge>
              <span className="text-xs text-slate-500">
                {r.lidos} contas lidas no Bling · {baixas.length} {r.gravado ? 'baixadas' : 'a baixar'} ({moeda(total)}) · {ignoradas.length} para conferir à mão
                {r.periodo.dataInicial ? ` · ${data(r.periodo.dataInicial)} a ${data(r.periodo.dataFinal)}` : ''}
              </span>
            </div>
            <TabelaBaixas linhas={baixas} vazio="Tudo em dia: nenhuma conta paga no Bling está em aberto aqui." />
            {ignoradas.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-slate-600">Pagas no Bling, mas não baixei sozinho</p>
                <TabelaBaixas linhas={ignoradas} mostrarMotivo vazio="" />
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function TabelaBaixas({ linhas, vazio, mostrarMotivo }: { linhas: BaixaBling[]; vazio: string; mostrarMotivo?: boolean }) {
  if (!linhas.length) return vazio ? <p className="text-sm text-slate-500">{vazio}</p> : null;
  return (
    <div className="max-h-80 overflow-auto rounded-md border border-slate-100">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-slate-50 text-left text-slate-500">
          <tr>
            <th className="px-2 py-1 font-medium">Fornecedor / descrição</th>
            <th className="px-2 py-1 font-medium">Vencimento</th>
            <th className="px-2 py-1 text-right font-medium">Valor</th>
            <th className="px-2 py-1 font-medium">No Bling</th>
            <th className="px-2 py-1 font-medium">Pago em</th>
            <th className="px-2 py-1 text-right font-medium">Pago</th>
            {mostrarMotivo && <th className="px-2 py-1 font-medium">Por quê</th>}
          </tr>
        </thead>
        <tbody>
          {linhas.map((b) => (
            <tr key={`${b.contaId}-${b.blingId}`} className="border-t border-slate-100">
              <td className="px-2 py-1">{b.fornecedor ?? '—'}<span className="block text-[10px] text-slate-400">{b.descricao}</span></td>
              <td className="px-2 py-1">{data(b.vencimento)}</td>
              <td className="num px-2 py-1 text-right">{moeda(b.valor)}</td>
              <td className="px-2 py-1">{b.situacaoBling === 'PAGO' ? 'Paga' : 'Paga em parte'}</td>
              <td className="px-2 py-1">{b.dataPagamento ? data(b.dataPagamento) : '—'}</td>
              <td className="num px-2 py-1 text-right">{moeda(b.valorPagoBling)}</td>
              {mostrarMotivo && <td className="px-2 py-1 text-amber-700">{b.motivo}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
