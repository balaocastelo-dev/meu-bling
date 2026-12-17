/**
 * MURAL DE AVISOS DOS BOTS
 *   npx tsx testes/avisos-bots.ts <url da API>
 *
 * Cobre: publicar com chave mb_ (com e sem a permissão avisos_bots), Bearer, validação de
 * payload e de link, 403 para quem não é ADMIN, dispensa de um ADMIN sem dispensar o outro,
 * e aviso expirado fora da lista padrão.
 */
import { BASE, SUF, encerrar, entrar, secao, verifica } from './lib.js';

async function comChave(chave: string, metodo: string, rota: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await fetch(BASE + rota, {
    method: metodo,
    headers: { 'x-api-key': chave, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const texto = await r.text();
  let json: any = texto;
  try {
    json = JSON.parse(texto);
  } catch {
    /* texto */
  }
  return { status: r.status, json };
}

async function main() {
  const admin = await entrar('admin@balao.info', 'admin123');
  const criados: number[] = [];
  const guardar = (a: any) => {
    if (a?.id) criados.push(a.id);
    return a;
  };

  try {
    secao('Catálogo da chave traz a área avisos_bots');
    const recursos = await admin.get('/api-externa/recursos');
    const area = recursos?.recursos?.find((r: any) => r.chave === 'avisos_bots');
    verifica(!!area && /Avisos dos bots/.test(area.nome), 'a tela de chaves recebe a permissão Avisos dos bots', area?.nome);

    secao('Chave sem permissão não publica');
    const sem = await admin.post('/api-externa/chaves', { nome: `Sem avisos ${SUF}`, permissoes: { vendas: 'LEITURA' } }, 201);
    const negado = await comChave(sem.chave, 'POST', '/avisos-bots', { titulo: 'Não pode', texto: 'Sem a área liberada.' });
    verifica(negado.status === 403 && negado.json?.code === 'CHAVE_SEM_PERMISSAO', 'POST sem avisos_bots → 403 CHAVE_SEM_PERMISSAO', negado.json);
    verifica((await comChave(sem.chave, 'GET', '/avisos-bots')).status === 403, 'GET sem avisos_bots → 403');

    secao('Chave com leitura lista e não publica; gravação publica');
    const leitura = await admin.post('/api-externa/chaves', { nome: `Lê avisos ${SUF}`, permissoes: { avisos_bots: 'LEITURA' } }, 201);
    const soLer = await comChave(leitura.chave, 'POST', '/avisos-bots', { titulo: 'Não grava', texto: 'Só leitura.' });
    verifica(soLer.status === 403 && soLer.json?.code === 'CHAVE_SEM_PERMISSAO', 'LEITURA não publica → 403', soLer.json);
    verifica((await comChave(leitura.chave, 'GET', '/avisos-bots')).status === 200, 'LEITURA lista → 200');

    const gravar = await admin.post('/api-externa/chaves', { nome: `Publica avisos ${SUF}`, permissoes: { avisos_bots: 'GRAVACAO' } }, 201);
    verifica(/^mb_[0-9a-f]{48}$/.test(gravar?.chave || ''), 'chave de avisos no formato mb_', gravar?.prefixo);
    const publicado = await comChave(gravar.chave, 'POST', '/avisos-bots', {
      titulo: 'Anúncio sem verba',
      texto: 'A campanha de notebooks parou hoje.\nConfira a conta.',
      nivel: 'aviso',
      origem: 'Google Ads',
      link: 'https://ads.google.com/campanha',
      popup: true,
    });
    verifica(publicado.status === 201 && publicado.json?.titulo === 'Anúncio sem verba' && publicado.json?.origem === 'Google Ads' && publicado.json?.nivel === 'aviso', 'POST com X-API-Key → 201', publicado.json);
    guardar(publicado.json);

    const bearer = await fetch(BASE + '/avisos-bots', {
      method: 'POST',
      headers: { authorization: `Bearer ${gravar.chave}`, 'content-type': 'application/json' },
      body: JSON.stringify({ titulo: 'Pelo Bearer', texto: 'Mesma chave no Authorization.', origem: 'Mercado Livre', nivel: 'info', popup: false }),
    });
    const bearerJson: any = await bearer.json();
    verifica(bearer.status === 201 && bearerJson?.popup === false && bearerJson?.origem === 'Mercado Livre', 'Authorization: Bearer mb_… também publica', bearer.status);
    guardar(bearerJson);

    const padrao = await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Padrão do bot', texto: 'Sem nível e sem origem.' });
    verifica(padrao.status === 201 && padrao.json?.nivel === 'aviso' && padrao.json?.origem === 'Bot' && padrao.json?.popup === true, 'nível, origem e pop-up têm padrão', padrao.json);
    guardar(padrao.json);

    secao('Validação do payload e do link');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { texto: 'Sem título' })).status === 400, 'sem título → 400');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: '  ', texto: 'Vazio' })).status === 400, 'título em branco → 400');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'X', texto: '' })).status === 400, 'sem texto → 400');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'X'.repeat(161), texto: 'longo' })).status === 400, 'título acima de 160 → 400');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Nível', texto: 'ruim', nivel: 'critico' })).status === 400, 'nível fora de info|aviso|urgente → 400');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Link', texto: 'js', link: 'javascript:alert(1)' })).status === 400, 'javascript: não entra');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Link', texto: 'ftp', link: 'ftp://arquivos.exemplo' })).status === 400, 'ftp:// não entra');
    verifica((await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Link', texto: 'proto', link: '//evil.example' })).status === 400, 'link protocol-relative não entra');
    const relativo = await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Caminho interno', texto: 'Abre uma tela.', link: '/vendas', nivel: 'info' });
    verifica(relativo.status === 201 && relativo.json?.link === '/vendas', 'caminho /vendas é aceito', relativo.json?.link);
    guardar(relativo.json);
    const https = await comChave(gravar.chave, 'POST', '/avisos-bots', { titulo: 'Site', texto: 'Https.', link: 'http://localhost/painel', nivel: 'urgente' });
    verifica(https.status === 201 && https.json?.nivel === 'urgente', 'http:// é aceito e urgente grava', https.status);
    guardar(https.json);

    secao('Quem não é ADMIN recebe 403');
    await admin.post('/usuarios', { nome: 'Gerente Avisos', email: `gerente-avisos-${SUF}@teste.com`, senha: 'Senha@12345', perfil: 'GERENTE' }, 201);
    await admin.post('/usuarios', { nome: 'Vendedor Avisos', email: `vendedor-avisos-${SUF}@teste.com`, senha: 'Senha@12345', perfil: 'VENDEDOR' }, 201);
    const gerente = await entrar(`gerente-avisos-${SUF}@teste.com`, 'Senha@12345');
    const vendedor = await entrar(`vendedor-avisos-${SUF}@teste.com`, 'Senha@12345');
    for (const [nome, sessao] of [['GERENTE', gerente], ['VENDEDOR', vendedor]] as const) {
      verifica((await sessao.req('GET', '/avisos-bots', undefined, 403))?.code === 'SEM_PERMISSAO', `${nome} não lista o mural`);
      verifica((await sessao.req('POST', '/avisos-bots', { titulo: 'Não', texto: 'Não' }, 403))?.code === 'SEM_PERMISSAO', `${nome} não publica`);
      verifica((await sessao.req('POST', `/avisos-bots/${publicado.json.id}/dispensar`, {}, 403))?.code === 'SEM_PERMISSAO', `${nome} não dispensa`);
    }

    secao('Lista: urgência, dispensa por usuário e expirados');
    const listaChave = await comChave(gravar.chave, 'GET', '/avisos-bots');
    const ids = (listaChave.json?.data || []).map((a: any) => a.id);
    verifica(listaChave.status === 200 && ids.includes(publicado.json.id) && ids.includes(https.json.id), 'a chave com gravação lê os avisos que publicou');
    const primeiro = listaChave.json.data[0];
    verifica(primeiro?.nivel === 'urgente' && primeiro?.id === https.json.id, 'urgente vem antes de aviso e info', primeiro?.nivel);
    const infoAntes = listaChave.json.data.findIndex((a: any) => a.id === relativo.json.id);
    const avisoAntes = listaChave.json.data.findIndex((a: any) => a.id === publicado.json.id);
    verifica(avisoAntes >= 0 && infoAntes > avisoAntes, 'aviso vem antes de info', { avisoAntes, infoAntes });

    const total = await admin.post('/api-externa/chaves', { nome: `Total avisos ${SUF}`, permissoes: { avisos_bots: 'TOTAL' } }, 201);
    const chaveNaoDispensa = await comChave(total.chave, 'POST', `/avisos-bots/${publicado.json.id}/dispensar`, {});
    verifica(chaveNaoDispensa.status === 403, 'chave, mesmo com total, não dispensa', chaveNaoDispensa.json);
    verifica((await comChave(total.chave, 'DELETE', `/avisos-bots/${publicado.json.id}`)).status === 403, 'chave não arquiva');

    const d1 = await admin.post(`/avisos-bots/${publicado.json.id}/dispensar`, {});
    const d2 = await admin.post(`/avisos-bots/${publicado.json.id}/dispensar`, {});
    verifica(d1?.ok === true && d1?.usuarioId && d2?.dispensadoEm === d1?.dispensadoEm, 'dispensar duas vezes não muda a data', { d1: d1?.dispensadoEm, d2: d2?.dispensadoEm });
    const meus = await admin.get('/avisos-bots');
    const meu = meus.data.find((a: any) => a.id === publicado.json.id);
    verifica(meu?.dispensado === true, 'o ADMIN que dispensou vê dispensado=true');
    const outroAinda = meus.data.find((a: any) => a.id === https.json.id);
    verifica(outroAinda?.dispensado === false, 'outro aviso do mesmo ADMIN continua pendente');

    await admin.post('/usuarios', { nome: 'Admin Avisos 2', email: `admin-avisos-${SUF}@teste.com`, senha: 'Senha@12345', perfil: 'ADMIN' }, 201);
    const admin2 = await entrar(`admin-avisos-${SUF}@teste.com`, 'Senha@12345');
    const doOutro = await admin2.get('/avisos-bots');
    const vistoPeloOutro = doOutro.data.find((a: any) => a.id === publicado.json.id);
    verifica(vistoPeloOutro && vistoPeloOutro.dispensado === false, 'o outro ADMIN ainda não dispensou o mesmo aviso', vistoPeloOutro?.dispensado);
    verifica(doOutro.data.some((a: any) => a.id === publicado.json.id), 'o aviso não foi apagado para o segundo ADMIN');

    const expirado = guardar(await admin.post('/avisos-bots', {
      titulo: 'Já passou',
      texto: 'Este aviso não deve abrir.',
      nivel: 'urgente',
      expiraEm: new Date(Date.now() - 60_000).toISOString(),
    }, 201));
    const agora = await admin.get('/avisos-bots');
    verifica(!agora.data.some((a: any) => a.id === expirado.id), 'expirado fica de fora da lista padrão');
    verifica(agora.data[0]?.id !== expirado.id, 'expirado urgente não fura a ordem da lista atual');
    const historico = await admin.get('/avisos-bots?historico=1');
    verifica(historico.data.some((a: any) => a.id === expirado.id && a.expirado === true), 'historico=1 devolve o expirado');

    const todos = await admin.post('/avisos-bots/dispensar-todos', {});
    verifica(typeof todos?.dispensados === 'number' && todos.dispensados >= 1, 'dispensar todos grava os pop-ups pendentes', todos);
    const depois = await admin.get('/avisos-bots?somentePendentes=1');
    verifica(!depois.data.some((a: any) => a.popup && !a.dispensado), 'não sobra pop-up pendente para este ADMIN', depois.data?.length);

    const arquivado = guardar(await admin.post('/avisos-bots', { titulo: 'Para arquivar', texto: 'Sai da lista.', popup: true }, 201));
    const del = await admin.del(`/avisos-bots/${arquivado.id}`);
    verifica(del?.ativo === false, 'DELETE arquiva sem apagar', del);
    const semArquivado = await admin.get('/avisos-bots');
    verifica(!semArquivado.data.some((a: any) => a.id === arquivado.id), 'arquivado sai da lista padrão');
    const comArquivado = await admin.get('/avisos-bots?historico=1');
    verifica(comArquivado.data.some((a: any) => a.id === arquivado.id && a.ativo === false), 'o histórico guarda o arquivado');
  } finally {
    secao('Limpeza: arquiva os avisos deste teste para não abrir pop-up nas telas');
    const hist = await admin.get('/avisos-bots?historico=1').catch(() => null);
    const ids = new Set<number>([...criados, ...((hist?.data || []).map((a: any) => a.id) as number[])]);
    for (const id of ids) {
      if (id) await admin.del(`/avisos-bots/${id}`, [200, 404]);
    }
  }

  encerrar('Mural de avisos dos bots');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
