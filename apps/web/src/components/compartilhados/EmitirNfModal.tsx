/**
 * "Emitir nota fiscal" de uma venda ou OS, com o checklist da NF:
 * mostra TUDO o que falta (empresa, certificado, cliente, produtos…), cada item com o botão
 * que abre a tela certa para preencher. "Verificar de novo" (ou voltar para esta aba) refaz a checagem.
 * Só libera "Gerar nota" quando não há pendência que a SEFAZ rejeitaria.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, ExternalLink, Plus, RefreshCw, XCircle } from 'lucide-react';
import { api, ApiError, BASE_PATH, mensagemErro } from '@/lib/api';
import { chavePendenciaNfe, ncmDigitado } from '@/lib/cadastro-rapido-nfe';
import { Button, Input, Modal, Select, Textarea } from '@/components/ui';

export interface AcaoPendencia {
  rotulo: string;
  rota: string;
}
export interface PendenciaNfe {
  nivel: 'erro' | 'aviso';
  codigo: string;
  grupo: string;
  titulo: string;
  detalhe?: string;
  acoes?: AcaoPendencia[];
  /** NCM sugerido pelo robô de NF: botão "Confirmar NCM" */
  confirmarNcm?: { produtoId: number; ncm: string; produto: string };
  /** linha livre com produto cadastrado de mesmo nome: botão "Vincular ao produto" */
  vincularProduto?: { tipo: 'VENDA' | 'OS'; itemId: number; candidatos: { produtoId: number; nome: string }[] };
  /** linha livre sem produto cadastrado: formulário "Cadastrar produto aqui" na própria pendência */
  cadastroRapido?: { tipo: 'VENDA' | 'OS'; itemId: number; descricao: string };
}
export interface ChecagemNfe {
  podeEmitir: boolean;
  modelo: 55 | 65;
  erros: number;
  avisos: number;
  pendencias: PendenciaNfe[];
  ok: string[];
  resumo: { cliente: string; itensNota: number; proximoNumero: number; serie: number; ambiente: string; provedor: string };
}

/** Dados do produto criado no cadastro rápido (NCM, unidade e origem continuam obrigatórios). */
export interface ProdutoCadastroRapido {
  nome: string;
  ncm: string;
  unidade: string;
  origem: number;
}
export interface CadastroRapidoPayload {
  tipo: 'VENDA' | 'OS';
  itemId: number;
  produto: ProdutoCadastroRapido;
}

const GRUPOS: Record<string, string> = {
  DOCUMENTO: 'Nota',
  EMPRESA: 'Empresa',
  CONFIGURACAO: 'Configuração fiscal',
  ITENS: 'Produtos',
  CLIENTE: 'Cliente',
};

interface Props {
  aberto: boolean;
  onFechar: () => void;
  /** 'vendas' ou 'ordens-servico' */
  origem: 'vendas' | 'ordens-servico';
  id: number;
  numero?: number;
  onGerada: (notaId: number) => void;
}

/** Abre a tela de correção em outra aba, para o checklist continuar aberto aqui. */
function abrir(rota: string) {
  window.open(`${BASE_PATH}${rota}`, '_blank', 'noopener');
}

const fmtNcm = (n: string) => (n.length === 8 ? `${n.slice(0, 4)}.${n.slice(4, 6)}.${n.slice(6)}` : n);

const ORIGENS = [
  { valor: 0, rotulo: '0 — Nacional' },
  { valor: 1, rotulo: '1 — Estrangeira, importação direta' },
  { valor: 2, rotulo: '2 — Estrangeira, adquirida no mercado interno' },
];

/**
 * Cadastro rápido de produto dentro da pendência ITEM_SEM_PRODUTO: cria o produto,
 * vincula a linha livre e a checagem roda de novo — sem sair da tela de emissão.
 * O NCM continua obrigatório (8 dígitos) e nunca é inventado: quando o robô não tem
 * sugestão para o nome, o campo fica vazio para digitar e confirmar com o contador.
 */
function FormularioCadastroRapido({
  pendencia,
  onSalvar,
  salvando,
}: {
  pendencia: NonNullable<PendenciaNfe['cadastroRapido']>;
  onSalvar: (v: CadastroRapidoPayload) => void;
  salvando: boolean;
}) {
  const chaveLinha = `${pendencia.tipo}:${pendencia.itemId}`;
  const [linha, setLinha] = useState(chaveLinha);
  const [aberto, setAberto] = useState(false);
  const [nome, setNome] = useState(pendencia.descricao);
  const [nomeEditado, setNomeEditado] = useState(false);
  const [ncm, setNcm] = useState('');
  const [ncmEditado, setNcmEditado] = useState(false);
  const [unidade, setUnidade] = useState('UN');
  const [origem, setOrigem] = useState('0');
  const [erroNome, setErroNome] = useState('');
  const [erroNcm, setErroNcm] = useState('');
  const [erroUnidade, setErroUnidade] = useState('');

  // O checklist reordena (vínculo automático, "Verificar de novo"). Sem isto o
  // useState fica com o produto da linha em que o formulário nasceu, enquanto o
  // aviso já é de outra — e o salvar manda esse nome no itemId novo.
  if (linha !== chaveLinha) {
    setLinha(chaveLinha);
    setNome(pendencia.descricao);
    setNomeEditado(false);
    setNcm('');
    setNcmEditado(false);
    setUnidade('UN');
    setOrigem('0');
    setErroNome('');
    setErroNcm('');
    setErroUnidade('');
  } else if (!nomeEditado && nome !== pendencia.descricao) {
    setNome(pendencia.descricao);
  }

  const sugestao = useQuery({
    queryKey: ['sugerir-ncm', pendencia.tipo, pendencia.itemId, pendencia.descricao],
    queryFn: () => api.get<{ ncm: string; origem: string; motivo: string } | null>('/robo-nf/sugerir-ncm', { nome: pendencia.descricao }),
    enabled: aberto,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (sugestao.data?.ncm && !ncmEditado) setNcm(ncmDigitado(sugestao.data.ncm));
  }, [sugestao.data, ncmEditado]);

  if (!aberto) {
    return (
      <Button tamanho="sm" variante="sucesso" icone={<Plus className="h-3.5 w-3.5" />} onClick={() => setAberto(true)}>
        Cadastrar produto aqui
      </Button>
    );
  }

  const aplicarNcm = (bruto: string) => {
    setNcm(ncmDigitado(bruto));
    setNcmEditado(true);
    setErroNcm('');
  };
  const salvar = () => {
    const n = nome.trim();
    const d = ncmDigitado(ncm);
    let ok = true;
    setErroNome(n.length < 2 ? 'Informe o nome do produto.' : '');
    if (n.length < 2) ok = false;
    setErroNcm(d.length !== 8 || /^0+$/.test(d) ? 'O NCM precisa ter 8 dígitos — confira com o contador antes de salvar.' : '');
    if (d.length !== 8 || /^0+$/.test(d)) ok = false;
    setErroUnidade(!unidade.trim() ? 'Informe a unidade.' : '');
    if (!unidade.trim()) ok = false;
    if (!ok) return;
    onSalvar({ tipo: pendencia.tipo, itemId: pendencia.itemId, produto: { nome: n, ncm: d, unidade: unidade.trim().toUpperCase().slice(0, 6), origem: Number(origem) } });
  };

  return (
    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3" data-cadastro-item={pendencia.itemId} data-cadastro-descricao={pendencia.descricao}>
      <p className="text-xs font-medium text-slate-700">Cadastrar o produto sem sair desta tela — ele já entra vinculado a esta linha.</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <Input
          className="sm:col-span-2"
          label="Nome do produto"
          obrigatorio
          name={`nome-${pendencia.itemId}`}
          autoComplete="off"
          value={nome}
          erro={erroNome}
          onChange={(e) => { setNome(e.target.value); setNomeEditado(true); setErroNome(''); }}
        />
        <Input
          label="NCM (8 dígitos)"
          obrigatorio
          name={`ncm-${pendencia.itemId}`}
          autoComplete="off"
          value={ncm}
          erro={erroNcm}
          inputMode="numeric"
          spellCheck={false}
          ajuda={
            sugestao.data
              ? `Sugestão do robô: ${sugestao.data.motivo} — confira antes de salvar.`
              : sugestao.isFetched
                ? 'Sem sugestão para este nome — informe o NCM e confirme com o contador.'
                : 'Buscando sugestão do robô…'
          }
          onPaste={(e) => {
            const texto = e.clipboardData?.getData('text') ?? '';
            if (!/\d/.test(texto)) return;
            e.preventDefault();
            const el = e.currentTarget;
            const ini = el.selectionStart ?? ncm.length;
            const fim = el.selectionEnd ?? ini;
            aplicarNcm(`${ncm.slice(0, ini)}${texto}${ncm.slice(fim)}`);
          }}
          onChange={(e) => aplicarNcm(e.target.value)}
        />
        <Input label="Unidade" obrigatorio value={unidade} erro={erroUnidade} maxLength={6} onChange={(e) => { setUnidade(e.target.value.toUpperCase()); setErroUnidade(''); }} />
        <Select className="sm:col-span-2" label="Origem" value={origem} onChange={(e) => setOrigem(e.target.value)} opcoes={ORIGENS} />
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button tamanho="sm" variante="sucesso" carregando={salvando} onClick={salvar}>
          Cadastrar e vincular
        </Button>
        <Button tamanho="sm" variante="secundario" disabled={salvando} onClick={() => setAberto(false)}>
          Cancelar
        </Button>
      </div>
    </div>
  );
}

export function ListaPendenciasNfe({
  checagem,
  onConfirmarNcm,
  confirmando,
  onVincularProduto,
  vinculando,
  onCadastrarRapido,
  cadastrando,
}: {
  checagem: Pick<ChecagemNfe, 'pendencias' | 'ok'>;
  /** quando informado, mostra o botão "Confirmar NCM" nas sugestões do robô */
  onConfirmarNcm?: (c: NonNullable<PendenciaNfe['confirmarNcm']>) => void;
  confirmando?: number | null;
  /** quando informado, mostra o botão "Vincular ao produto" nas linhas livres com produto cadastrado de mesmo nome */
  onVincularProduto?: (v: { tipo: 'VENDA' | 'OS'; itemId: number; produtoId: number }) => void;
  vinculando?: number | null;
  /** quando informado, mostra o formulário "Cadastrar produto aqui" nas linhas livres sem produto cadastrado */
  onCadastrarRapido?: (v: CadastroRapidoPayload) => void;
  cadastrando?: number | null;
}) {
  return (
    <div className="space-y-3">
      {checagem.pendencias.map((p, i) => (
        <div
          key={chavePendenciaNfe(p, i)}
          className={
            p.nivel === 'erro'
              ? 'rounded-lg border border-red-200 bg-red-50 p-3'
              : 'rounded-lg border border-amber-200 bg-amber-50 p-3'
          }
        >
          <div className="flex items-start gap-2">
            {p.nivel === 'erro' ? <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />}
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{GRUPOS[p.grupo] || p.grupo}</p>
              <p className={p.nivel === 'erro' ? 'text-sm font-medium text-red-900' : 'text-sm font-medium text-amber-900'}>{p.titulo}</p>
              {p.detalhe && <p className="mt-0.5 text-xs text-gray-700">{p.detalhe}</p>}
              {(!!p.acoes?.length || (p.confirmarNcm && onConfirmarNcm)) && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {p.confirmarNcm && onConfirmarNcm && (
                    <Button tamanho="sm" variante="sucesso" icone={<CheckCircle2 className="h-3.5 w-3.5" />} carregando={confirmando === p.confirmarNcm.produtoId} onClick={() => onConfirmarNcm(p.confirmarNcm!)}>
                      Confirmar NCM {fmtNcm(p.confirmarNcm.ncm)}
                    </Button>
                  )}
                  {p.vincularProduto && onVincularProduto &&
                    p.vincularProduto.candidatos.map((c) => (
                      <Button
                        key={`vinc-${c.produtoId}`}
                        tamanho="sm"
                        variante="sucesso"
                        icone={<CheckCircle2 className="h-3.5 w-3.5" />}
                        carregando={vinculando === p.vincularProduto!.itemId}
                        onClick={() => onVincularProduto({ tipo: p.vincularProduto!.tipo, itemId: p.vincularProduto!.itemId, produtoId: c.produtoId })}
                      >
                        Vincular ao produto {c.produtoId}
                        {p.vincularProduto!.candidatos.length > 1 ? ` (${c.nome.slice(0, 40)})` : ''}
                      </Button>
                    ))}
                  {(p.acoes || []).map((a) => (
                    <Button key={a.rota} tamanho="sm" variante={p.nivel === 'erro' ? 'primario' : 'secundario'} iconeDireita={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => abrir(a.rota)}>
                      {a.rotulo}
                    </Button>
                  ))}
                </div>
              )}
              {p.codigo === 'ITEM_SEM_PRODUTO' && p.cadastroRapido && onCadastrarRapido && (
                <div className="mt-2">
                  <FormularioCadastroRapido key={`${p.cadastroRapido.tipo}-${p.cadastroRapido.itemId}`} pendencia={p.cadastroRapido} onSalvar={onCadastrarRapido} salvando={cadastrando === p.cadastroRapido.itemId} />
                </div>
              )}
            </div>
          </div>
        </div>
      ))}
      {checagem.ok?.length > 0 && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
          {checagem.ok.map((o) => (
            <p key={o} className="flex items-center gap-2 text-sm text-emerald-900">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> {o}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

export function EmitirNfModal({ aberto, onFechar, origem, id, numero, onGerada }: Props) {
  const [modelo, setModelo] = useState<55 | 65>(55);
  const [info, setInfo] = useState('');
  useEffect(() => {
    if (aberto) {
      setModelo(55);
      setInfo('');
    }
  }, [aberto]);

  const checagem = useQuery({
    queryKey: ['nfe-verificar', origem, id, modelo],
    queryFn: () => api.get<ChecagemNfe>(`/${origem}/${id}/nfe/verificar`, { modelo }),
    enabled: aberto,
    // voltou da aba onde corrigiu o cadastro → confere de novo sozinho
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const gerar = useMutation({
    mutationFn: () => api.post<{ notaId: number; numero: number }>(`/${origem}/${id}/gerar-nfe`, { modelo, informacoesComplementares: info || undefined }),
    onSuccess: (r) => {
      toast.success(`Nota nº ${r.numero} gerada.`, { description: 'Agora é só conferir e clicar em Transmitir.' });
      onGerada(r.notaId);
    },
    onError: (e) => {
      // pendência descoberta só na hora (cadastro mudou): mostra o checklist atualizado em vez de só o erro
      if (e instanceof ApiError && e.code === 'NFE_PENDENCIAS') checagem.refetch();
      toast.error(mensagemErro(e));
    },
  });

  const [cadastrando, setCadastrando] = useState<number | null>(null);
  const cadastrarRapido = useMutation({
    mutationFn: async (v: CadastroRapidoPayload) => {
      const p = await api.post<{ id: number }>('/produtos', { tipo: 'P', nome: v.produto.nome, ncm: v.produto.ncm, unidade: v.produto.unidade, origem: v.produto.origem, csosn: '102' });
      await api.post('/robo-nf/vincular-item', { tipo: v.tipo, itemId: v.itemId, produtoId: p.id });
    },
    onMutate: (v) => setCadastrando(v.itemId),
    onSuccess: () => {
      toast.success('Produto cadastrado e vinculado à linha.');
      checagem.refetch();
    },
    onError: (e) => toast.error(mensagemErro(e)),
    onSettled: () => setCadastrando(null),
  });

  const c = checagem.data;
  const titulo = `Emitir nota fiscal${numero ? ` — ${origem === 'vendas' ? 'venda' : 'OS'} nº ${numero}` : ''}`;

  return (
    <Modal
      aberto={aberto}
      onFechar={onFechar}
      tamanho="lg"
      titulo={titulo}
      descricao={c ? `Próxima nota: nº ${c.resumo.proximoNumero} · série ${c.resumo.serie} · ${c.resumo.ambiente}${c.resumo.provedor === 'mock' ? ' · SIMULADO' : ''}` : 'Conferindo o que a nota precisa…'}
      rodape={
        <>
          <Button variante="secundario" onClick={onFechar}>Fechar</Button>
          <Button variante="secundario" icone={<RefreshCw className="h-4 w-4" />} carregando={checagem.isFetching} onClick={() => checagem.refetch()}>Verificar de novo</Button>
          <Button variante="primario" disabled={!c?.podeEmitir} carregando={gerar.isPending} onClick={() => gerar.mutate()}>
            {c && !c.podeEmitir ? `Falta${c.erros > 1 ? 'm' : ''} ${c.erros} ite${c.erros > 1 ? 'ns' : 'm'}` : 'Gerar nota'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Select
            label="Tipo de nota"
            value={modelo}
            onChange={(e) => setModelo(Number(e.target.value) as 55 | 65)}
            opcoes={[{ valor: 55, rotulo: 'NF-e (modelo 55)' }, { valor: 65, rotulo: 'NFC-e (modelo 65 — consumidor)' }]}
          />
          <Textarea label="Informações complementares (opcional)" value={info} onChange={(e) => setInfo(e.target.value)} rows={2} />
        </div>

        {checagem.isLoading && <p className="text-sm text-gray-500">Conferindo empresa, certificado, cliente e produtos…</p>}
        {checagem.isError && <p className="text-sm text-red-700">{mensagemErro(checagem.error)}</p>}

        {c && (
          <>
            {c.podeEmitir ? (
              <div className="flex items-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white">
                <CheckCircle2 className="h-4 w-4" /> Tudo certo para emitir{c.avisos ? ` (${c.avisos} aviso${c.avisos > 1 ? 's' : ''} para conferir)` : ''}.
              </div>
            ) : (
              <div className="rounded-lg bg-red-600 px-3 py-2 text-sm text-white">
                <p className="font-medium">Faltam {c.erros} coisa{c.erros > 1 ? 's' : ''} para a nota sair.</p>
                <p className="text-xs text-red-50">Linha sem produto pode ser cadastrada aqui mesmo, sem sair desta tela; o restante abre em outra aba já no lugar certo. Salve lá e volte — a lista se atualiza sozinha.</p>
              </div>
            )}
            <ListaPendenciasNfe checagem={c} onCadastrarRapido={(v) => cadastrarRapido.mutate(v)} cadastrando={cadastrando} />
          </>
        )}
      </div>
    </Modal>
  );
}
