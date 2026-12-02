-- Prazo de garantia escolhido na emissão da venda (meses ou dias), no geral e por item.
-- Colunas novas, todas nulas: venda antiga sem prazo gravado não muda de comportamento.
ALTER TABLE "Produto" ADD COLUMN "garantiaMeses" INTEGER;
ALTER TABLE "CategoriaProduto" ADD COLUMN "garantiaMeses" INTEGER;
ALTER TABLE "Venda" ADD COLUMN "garantiaValor" INTEGER;
ALTER TABLE "Venda" ADD COLUMN "garantiaUnidade" TEXT;
ALTER TABLE "VendaItem" ADD COLUMN "garantiaValor" INTEGER;
ALTER TABLE "VendaItem" ADD COLUMN "garantiaUnidade" TEXT;
