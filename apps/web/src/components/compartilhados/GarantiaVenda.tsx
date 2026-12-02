/**
 * Escolha do prazo de garantia: 3, 6 ou 12 meses, ou um valor livre em meses ou dias.
 * Usado na emissão da venda e na correção de uma venda já emitida.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { FileText, Printer, ShieldCheck } from 'lucide-react';
import { abrirEmNovaAba, api, mensagemErro } from '@/lib/api';
import { Button } from '@/components/ui';
import { data } from '@/lib/format';
import { fimGarantia, textoPrazo, type Prazo, type UnidadePrazo } from '@/lib/garantia';

const ATALHOS = [3, 6, 12] as const;

export function SeletorPrazo({
  valor,
  unidade,
  onChange,
  desabilitado,
}: {
  valor: number;
  unidade: UnidadePrazo;
  onChange: (valor: number, unidade: UnidadePrazo) => void;
  desabilitado?: boolean;
}) {
  const atalho = unidade === 'MESES' && ATALHOS.includes(valor as 3 | 6 | 12);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="inline-flex overflow-hidden rounded-lg border border-slate-300">
        {ATALHOS.map((m) => (
          <button
            key={m}
            type="button"
            disabled={desabilitado}
            onClick={() => onChange(m, 'MESES')}
            className={
              'px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50 ' +
              (atalho && valor === m ? 'bg-emerald-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50') +
              (m !== ATALHOS[0] ? ' border-l border-slate-300' : '')
            }
          >
            {m} meses
          </button>
        ))}
      </div>
      <label className="flex items-center gap-1 text-xs text-slate-500">
        Outro
        <input
          type="number"
          min={1}
          max={unidade === 'DIAS' ? 3650 : 120}
          disabled={desabilitado}
          value={atalho ? '' : valor}
          placeholder="livre"
          aria-label="Prazo livre"
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isInteger(n) && n >= 1) onChange(n, unidade);
          }}
          className="h-8 w-16 rounded-md border border-slate-300 px-2 text-sm text-slate-800 disabled:bg-slate-50"
        />
        <select
          aria-label="Unidade do prazo"
          disabled={desabilitado}
          value={unidade}
          onChange={(e) => onChange(Math.max(1, valor), e.target.value as UnidadePrazo)}
          className="h-8 rounded-md border border-slate-300 bg-white px-1.5 text-xs text-slate-700 disabled:bg-slate-50"
        >
          <option value="MESES">meses</option>
          <option value="DIAS">dias</option>
        </select>
      </label>
    </div>
  );
}

export function linhaAte(iso: string, prazo: Prazo) {
  const fim = fimGarantia(iso, prazo);
  if (!fim) return textoPrazo(prazo);
  return `${textoPrazo(prazo)}, até ${data(fim)}`;
}

interface ItemEditavel {
  id?: number;
  descricao: string;
  garantiaValor?: number | null;
  garantiaUnidade?: string | null;
  garantiaEfetiva?: { valor: number; unidade: UnidadePrazo; salva?: boolean } | null;
}

function prazoDoItem(it: ItemEditavel): Prazo {
  if (it.garantiaValor && (it.garantiaUnidade === 'MESES' || it.garantiaUnidade === 'DIAS')) {
    return { valor: it.garantiaValor, unidade: it.garantiaUnidade };
  }
  if (it.garantiaEfetiva?.valor) return { valor: it.garantiaEfetiva.valor, unidade: it.garantiaEfetiva.unidade };
  return { valor: 3, unidade: 'MESES' };
}

/**
 * Corrige o prazo de uma venda já emitida (estoque lançado ou não) e regera o PDF.
 * O certificado é aberto de novo com o prazo salvo.
 */
export function EditorGarantiaVenda({
  vendaId,
  dataVenda,
  garantiaValor,
  garantiaUnidade,
  itens,
  antiga,
}: {
  vendaId: number;
  dataVenda: string;
  garantiaValor?: number | null;
  garantiaUnidade?: string | null;
  itens: ItemEditavel[];
  /** venda sem prazo gravado: o que aparece é o que já saía no documento */
  antiga?: boolean;
}) {
  const qc = useQueryClient();
  const inicialGeral: Prazo =
    garantiaValor && (garantiaUnidade === 'MESES' || garantiaUnidade === 'DIAS')
      ? { valor: garantiaValor, unidade: garantiaUnidade }
      : { valor: 3, unidade: 'MESES' };
  const [geral, setGeral] = useState<Prazo>(inicialGeral);
  const [porItem, setPorItem] = useState<Record<number, Prazo>>({});

  useEffect(() => {
    setGeral(inicialGeral);
    setPorItem(Object.fromEntries(itens.filter((i) => i.id).map((i) => [i.id as number, prazoDoItem(i)])));
    // só reinicia quando a venda recarrega
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vendaId, garantiaValor, garantiaUnidade, itens.map((i) => `${i.id}:${i.garantiaValor}:${i.garantiaUnidade}`).join('|')]);

  const salvar = useMutation({
    mutationFn: () =>
      api.put(`/vendas/${vendaId}/documentos/garantia`, {
        geral,
        itens: itens
          .filter((i) => i.id && porItem[i.id])
          .map((i) => ({ itemId: i.id, valor: porItem[i.id!].valor, unidade: porItem[i.id!].unidade })),
      }),
    onSuccess: () => {
      toast.success('Prazo salvo. O PDF e o certificado passam a usar este prazo.');
      qc.invalidateQueries({ queryKey: ['venda', String(vendaId)] });
      qc.invalidateQueries({ queryKey: ['documentos-resumo', vendaId] });
    },
    onError: (e) => toast.error(mensagemErro(e)),
  });

  const abrir = async (formato: 'a4' | 'garantia') => {
    try {
      await salvar.mutateAsync();
      await abrirEmNovaAba(`/vendas/${vendaId}/documentos`, { formato });
    } catch (e) {
      toast.error(mensagemErro(e));
    }
  };

  const pdf = async () => {
    try {
      await salvar.mutateAsync();
      await abrirEmNovaAba(`/vendas/${vendaId}/pdf`);
    } catch (e) {
      toast.error(mensagemErro(e));
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
      <div className="mb-2 flex items-center gap-2 text-sm font-medium text-emerald-900">
        <ShieldCheck className="h-4 w-4 text-emerald-600" /> Prazo de garantia
      </div>
      {antiga && (
        <p className="mb-2 text-xs text-amber-800">
          Esta venda não tinha prazo salvo. O que aparece em cada item é o que já saía no documento (3 meses no item comum). Salve para corrigir e regerar o PDF e o certificado.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-xs font-medium text-slate-600">Prazo geral</span>
        <SeletorPrazo valor={geral.valor} unidade={geral.unidade} onChange={(valor, unidade) => setGeral({ valor, unidade })} />
        <span className="text-xs text-slate-500">{linhaAte(dataVenda, geral)}</span>
        <button
          type="button"
          className="text-xs font-medium text-emerald-700 underline"
          onClick={() => setPorItem(Object.fromEntries(itens.filter((i) => i.id).map((i) => [i.id as number, geral])))}
        >
          Aplicar em todos os itens
        </button>
      </div>
      <ul className="mt-3 space-y-2">
        {itens.map((it) =>
          it.id ? (
            <li key={it.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-white bg-white/80 px-2.5 py-2">
              <span className="min-w-[10rem] flex-1 text-sm text-slate-800">{it.descricao}</span>
              <SeletorPrazo
                valor={porItem[it.id]?.valor ?? 3}
                unidade={porItem[it.id]?.unidade ?? 'MESES'}
                onChange={(valor, unidade) => setPorItem((p) => ({ ...p, [it.id!]: { valor, unidade } }))}
              />
              <span className="text-xs text-slate-500">{porItem[it.id] ? linhaAte(dataVenda, porItem[it.id]) : ''}</span>
            </li>
          ) : null,
        )}
      </ul>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button tamanho="sm" variante="primario" icone={<ShieldCheck className="h-3.5 w-3.5" />} carregando={salvar.isPending} onClick={() => salvar.mutate()}>
          Salvar prazo
        </Button>
        <Button tamanho="sm" variante="secundario" icone={<Printer className="h-3.5 w-3.5" />} carregando={salvar.isPending} onClick={() => abrir('garantia')}>
          Regerar certificado
        </Button>
        <Button tamanho="sm" variante="secundario" icone={<FileText className="h-3.5 w-3.5" />} carregando={salvar.isPending} onClick={pdf}>
          Regerar PDF
        </Button>
      </div>
    </div>
  );
}
