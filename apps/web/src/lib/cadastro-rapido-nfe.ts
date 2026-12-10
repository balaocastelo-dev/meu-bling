/**
 * Cadastro rápido de produto na emissão da NF.
 *
 * A lista de pendências muda de ordem quando o checklist atualiza (um item livre
 * é vinculado, some um erro acima). A chave da linha tem de ser o item, não a
 * posição na lista — senão o React reaproveita o formulário de outra linha: o
 * aviso fala de um produto e o campo Nome fica com outro, e o cadastro grava
 * nessa linha errada.
 */
export function chavePendenciaNfe(
  p: {
    codigo: string;
    titulo?: string;
    cadastroRapido?: { tipo: string; itemId: number };
    vincularProduto?: { tipo: string; itemId: number };
    confirmarNcm?: { produtoId: number };
  },
  i: number,
): string {
  const livre = p.cadastroRapido ?? p.vincularProduto;
  if (livre) return `${p.codigo}:${livre.tipo}:${livre.itemId}`;
  if (p.confirmarNcm) return `${p.codigo}:${p.confirmarNcm.produtoId}`;
  return `${p.codigo}:${i}:${p.titulo ?? ''}`;
}

/**
 * NCM colado ou digitado no cadastro rápido.
 * O código oficial tem 8 dígitos e na tabela sai com pontos (8517.62.41).
 * Fica só com os dígitos, no máximo 8: "8517.62.41" e "85176241" viram "85176241".
 *
 * O input NÃO pode ter maxLength={8}. O navegador corta o texto colado nesse
 * limite antes do onChange: "8517.62.41" tem 10 caracteres, sobram "8517.62."
 * e, sem os pontos, restam 6 dígitos — somem os 2 últimos.
 */
export function ncmDigitado(bruto: string): string {
  return String(bruto ?? '').replace(/\D/g, '').slice(0, 8);
}
