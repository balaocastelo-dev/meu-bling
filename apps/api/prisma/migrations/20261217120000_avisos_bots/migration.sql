-- Mural de avisos dos bots. Só cria tabelas novas: não altera nem apaga dado existente.

CREATE TABLE "AvisoBot" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "titulo" TEXT NOT NULL,
    "texto" TEXT NOT NULL,
    "nivel" TEXT NOT NULL DEFAULT 'aviso',
    "origem" TEXT NOT NULL DEFAULT 'Bot',
    "link" TEXT,
    "popup" BOOLEAN NOT NULL DEFAULT true,
    "ativo" BOOLEAN NOT NULL DEFAULT true,
    "expiraEm" DATETIME,
    "criadoEm" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizadoEm" DATETIME NOT NULL
);

CREATE TABLE "AvisoBotLeitura" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "avisoId" INTEGER NOT NULL,
    "usuarioId" INTEGER NOT NULL,
    "dispensadoEm" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AvisoBotLeitura_avisoId_fkey" FOREIGN KEY ("avisoId") REFERENCES "AvisoBot" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AvisoBotLeitura_usuarioId_fkey" FOREIGN KEY ("usuarioId") REFERENCES "Usuario" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "AvisoBotLeitura_avisoId_usuarioId_key" ON "AvisoBotLeitura"("avisoId", "usuarioId");
CREATE INDEX "AvisoBot_ativo_expiraEm_idx" ON "AvisoBot"("ativo", "expiraEm");
CREATE INDEX "AvisoBotLeitura_usuarioId_idx" ON "AvisoBotLeitura"("usuarioId");
