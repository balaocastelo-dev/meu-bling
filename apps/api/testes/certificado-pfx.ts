/**
 * PFX legado (RC2-40 + 3DES, o que o OpenSSL 3 do Node recusa) e PFX moderno (AES)
 * precisam abrir para o TLS da SEFAZ e para a assinatura do XML.
 *
 * O arquivo de teste é gerado aqui e apagado no final. A senha fica só na memória.
 *   npx tsx testes/certificado-pfx.ts
 */
import crypto, { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import forge from 'node-forge';
import { SignedXml } from 'xml-crypto';
import { assinarXml } from '../src/integracoes/fiscal/assinatura.js';
import { AppError } from '../src/lib/errors.js';

process.env.NODE_ENV ||= 'test';
process.env.DATABASE_URL ||= `file:${path.join(os.tmpdir(), 'meu-bling-pfx-leitura.db')}`;

const { lerPfx, criarAgenteTls } = await import('../src/integracoes/fiscal/certificado.js');
type CertificadoA1 = import('../src/integracoes/fiscal/certificado.js').CertificadoA1;

let falhas = 0;

function verifica(cond: unknown, msg: string, veio?: unknown) {
  if (cond) {
    console.log('  ✔ ' + msg);
    return;
  }
  falhas++;
  const extra = veio === undefined ? '' : ` — veio: ${typeof veio === 'string' ? veio : JSON.stringify(veio)}`;
  console.log('  ✖ ' + msg + extra);
}

function textoSeguro(e: unknown): string {
  const bruto = e instanceof Error ? `${(e as { code?: string }).code || ''} ${e.message}` : String(e);
  return bruto.replace(/-----BEGIN[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[redigido]').slice(0, 180);
}

function openssl(dir: string, args: string[], senha?: string) {
  const r = spawnSync('openssl', args, {
    cwd: dir,
    env: { ...process.env, ...(senha ? { PFX_SENHA: senha } : {}) },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) {
    const detalhe = textoSeguro(`${r.stderr || r.stdout || 'openssl falhou'}`);
    throw new Error(`openssl ${args[0]} saiu com ${r.status}: ${detalhe}`);
  }
}

/** PFX de teste: titular + intermediária. Legado = RC2-40 no certificado e 3DES na chave. */
function gerarPfxOpenssl(dir: string, senha: string): { legado: Buffer; moderno: Buffer; servidorKey: Buffer; servidorCert: Buffer } {
  fs.writeFileSync(path.join(dir, 'int.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=keyCertSign,cRLSign\n');
  fs.writeFileSync(path.join(dir, 'leaf.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n');
  openssl(dir, ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', 'root.key', '-out', 'root.crt', '-days', '2', '-nodes', '-subj', '/CN=Root Teste', '-addext', 'basicConstraints=critical,CA:TRUE']);
  openssl(dir, ['req', '-newkey', 'rsa:2048', '-keyout', 'int.key', '-out', 'int.csr', '-nodes', '-subj', '/CN=Intermediaria Teste']);
  openssl(dir, ['x509', '-req', '-in', 'int.csr', '-CA', 'root.crt', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'int.crt', '-days', '2', '-extfile', 'int.ext']);
  openssl(dir, ['req', '-newkey', 'rsa:2048', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-nodes', '-subj', '/CN=EMPRESA TESTE:12345678000199']);
  openssl(dir, ['x509', '-req', '-in', 'leaf.csr', '-CA', 'int.crt', '-CAkey', 'int.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '2', '-extfile', 'leaf.ext']);
  openssl(dir, ['pkcs12', '-export', '-out', 'moderno.pfx', '-inkey', 'leaf.key', '-in', 'leaf.crt', '-certfile', 'int.crt', '-passout', 'env:PFX_SENHA'], senha);
  openssl(dir, ['pkcs12', '-export', '-legacy', '-out', 'legado.pfx', '-inkey', 'leaf.key', '-in', 'leaf.crt', '-certfile', 'int.crt', '-certpbe', 'PBE-SHA1-RC2-40', '-keypbe', 'PBE-SHA1-3DES', '-macalg', 'SHA1', '-passout', 'env:PFX_SENHA'], senha);
  return {
    legado: fs.readFileSync(path.join(dir, 'legado.pfx')),
    moderno: fs.readFileSync(path.join(dir, 'moderno.pfx')),
    servidorKey: fs.readFileSync(path.join(dir, 'root.key')),
    servidorCert: fs.readFileSync(path.join(dir, 'root.crt')),
  };
}

/** PFX só com node-forge, chave cifrada em 3DES (o certificado fica em claro, como a lib gera). */
function gerarPfxForge3des(senha: string): Buffer {
  const par = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = par.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 2 * 86_400_000);
  const attrs = [{ name: 'commonName', value: 'FORGE TESTE:12345678000199' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(par.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(par.privateKey, cert, senha, { algorithm: '3des', useMac: true });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

function nodeRecusaPfx(pfx: Buffer, senha: string): string {
  try {
    tls.createSecureContext({ pfx, passphrase: senha });
    return '';
  } catch (e) {
    return String((e as { code?: string }).code || 'ERRO');
  }
}

function nomesDaCadeia(cadeiaPem: string): string[] {
  return cadeiaPem
    .split(/(?=-----BEGIN CERTIFICATE-----)/)
    .filter((p) => p.includes('BEGIN CERTIFICATE'))
    .map((p) => {
      const assunto = new X509Certificate(p).subject;
      return assunto.match(/(?:^|\n)CN=([^\n]+)/)?.[1] || '';
    });
}

function chaveConfereComCertificado(cert: CertificadoA1): boolean {
  const dados = Buffer.from('teste-nfe');
  const assinatura = crypto.sign('RSA-SHA1', dados, cert.chavePrivadaPem);
  return crypto.verify('RSA-SHA1', dados, cert.certificadoPem, assinatura);
}

function assinaturaXmlConfere(cert: CertificadoA1): boolean {
  const xml = `<evento xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00"><infEvento Id="ID1"><n>1</n></infEvento></evento>`;
  const assinado = assinarXml(xml, cert, 'infEvento', 'ID1');
  const trecho = assinado.match(/<Signature[\s\S]*?<\/Signature>/);
  if (!trecho) return false;
  const sig = new SignedXml({ publicCert: cert.certificadoPem });
  sig.loadSignature(trecho[0]);
  return sig.checkSignature(assinado);
}

function codigoErro(e: unknown): string {
  return e instanceof AppError ? e.code : '';
}

function apresentar(porta: number, cert: CertificadoA1): Promise<string> {
  const agent = criarAgenteTls(cert, { rejectUnauthorized: false });
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: porta, path: '/', method: 'GET', agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        agent.destroy();
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    req.on('error', (e) => {
      agent.destroy();
      reject(e);
    });
    req.end();
  });
}

async function comServidor(key: Buffer, cert: Buffer, fn: (porta: number) => Promise<void>) {
  const srv = https.createServer({ key, cert, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    const sock = req.socket as tls.TLSSocket;
    const nomes: string[] = [];
    let atual: tls.PeerCertificate | undefined = sock.getPeerCertificate(true);
    const vistos = new Set<string>();
    while (atual?.raw && atual.fingerprint && !vistos.has(atual.fingerprint)) {
      vistos.add(atual.fingerprint);
      if (atual.subject?.CN) nomes.push(String(atual.subject.CN));
      atual = atual.issuerCertificate;
    }
    res.end(nomes.join('|'));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const endereco = srv.address() as net.AddressInfo;
  try {
    await fn(endereco.port);
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(null)));
  }
}

async function main() {
  const senha = crypto.randomBytes(18).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meu-bling-pfx-'));
  try {
    const arquivos = gerarPfxOpenssl(dir, senha);
    const legadoCodigo = nodeRecusaPfx(arquivos.legado, senha);
    verifica(legadoCodigo === 'ERR_CRYPTO_UNSUPPORTED_OPERATION', 'o Node recusa o PFX legado antes da correção', legadoCodigo);
    verifica(nodeRecusaPfx(arquivos.moderno, senha) === '', 'o Node abre o PFX moderno (AES)');

    console.log('PFX legado (RC2-40 / 3DES)');
    const legado = lerPfx(arquivos.legado, senha);
    verifica(legado.formatoTls === 'pem', 'legado segue em PEM no TLS', legado.formatoTls);
    verifica(legado.cnpj === '12345678000199', 'CNPJ sai do CN do titular', legado.cnpj);
    verifica(legado.nome.includes('EMPRESA TESTE'), 'nome é o do titular');
    verifica(legado.validade.getTime() > Date.now(), 'validade está no futuro');
    const nomesLegado = nomesDaCadeia(legado.cadeiaPem);
    verifica(nomesLegado[0] === 'EMPRESA TESTE:12345678000199' && nomesLegado.includes('Intermediaria Teste'), 'cadeia traz o titular e a intermediária', nomesLegado.join(','));
    verifica(chaveConfereComCertificado(legado), 'chave privada confere com o certificado do titular');
    verifica(assinaturaXmlConfere(legado), 'assinatura XML do legado valida');

    console.log('PFX moderno (AES)');
    const moderno = lerPfx(arquivos.moderno, senha);
    verifica(moderno.formatoTls === 'pfx', 'moderno continua no PFX', moderno.formatoTls);
    verifica(moderno.cnpj === '12345678000199', 'CNPJ do moderno', moderno.cnpj);
    const nomesModerno = nomesDaCadeia(moderno.cadeiaPem);
    verifica(nomesModerno[0] === 'EMPRESA TESTE:12345678000199' && nomesModerno.includes('Intermediaria Teste'), 'cadeia do moderno', nomesModerno.join(','));
    verifica(chaveConfereComCertificado(moderno), 'chave do moderno confere');
    verifica(assinaturaXmlConfere(moderno), 'assinatura XML do moderno valida');

    console.log('Handshake TLS (sem sair para a SEFAZ)');
    await comServidor(arquivos.servidorKey, arquivos.servidorCert, async (porta) => {
      let apresentadoLegado = '';
      let apresentadoModerno = '';
      try {
        apresentadoLegado = await apresentar(porta, legado);
      } catch (e) {
        verifica(false, 'handshake com PFX legado', textoSeguro(e));
      }
      try {
        apresentadoModerno = await apresentar(porta, moderno);
      } catch (e) {
        verifica(false, 'handshake com PFX moderno', textoSeguro(e));
      }
      verifica(apresentadoLegado.startsWith('EMPRESA TESTE:12345678000199') && apresentadoLegado.includes('Intermediaria Teste'), 'TLS legado apresenta titular e intermediária', apresentadoLegado);
      verifica(apresentadoModerno.startsWith('EMPRESA TESTE:12345678000199') && apresentadoModerno.includes('Intermediaria Teste'), 'TLS moderno apresenta titular e intermediária', apresentadoModerno);
    });

    console.log('Senha errada e arquivo inválido');
    try {
      lerPfx(arquivos.legado, `${senha}-nao`);
      verifica(false, 'senha errada no legado deve falhar');
    } catch (e) {
      verifica(codigoErro(e) === 'CERT_SENHA', 'senha errada no legado', codigoErro(e));
    }
    try {
      lerPfx(arquivos.moderno, `${senha}-nao`);
      verifica(false, 'senha errada no moderno deve falhar');
    } catch (e) {
      verifica(codigoErro(e) === 'CERT_SENHA', 'senha errada no moderno', codigoErro(e));
    }
    try {
      lerPfx(Buffer.from('isto-nao-e-um-pfx'), senha);
      verifica(false, 'arquivo inválido deve falhar');
    } catch (e) {
      verifica(codigoErro(e) === 'CERT_INVALIDO', 'arquivo que não é PFX', codigoErro(e));
    }

    console.log('PFX gerado pelo node-forge com 3DES');
    const forgePfx = gerarPfxForge3des(senha);
    const forgeCodigo = nodeRecusaPfx(forgePfx, senha);
    const forgeCert = lerPfx(forgePfx, senha);
    verifica(forgeCert.formatoTls === (forgeCodigo ? 'pem' : 'pfx'), '3DES do forge usa PEM só se o Node recusar o arquivo', forgeCert.formatoTls);
    verifica(forgeCert.cnpj === '12345678000199', 'CNPJ do PFX forge', forgeCert.cnpj);
    verifica(chaveConfereComCertificado(forgeCert), 'chave do PFX forge confere');
    verifica(assinaturaXmlConfere(forgeCert), 'assinatura XML do PFX forge valida');
    await comServidor(arquivos.servidorKey, arquivos.servidorCert, async (porta) => {
      let apresentado = '';
      try {
        apresentado = await apresentar(porta, forgeCert);
      } catch (e) {
        verifica(false, 'handshake com PFX 3DES do forge', textoSeguro(e));
      }
      verifica(apresentado.startsWith('FORGE TESTE:12345678000199'), 'TLS do PFX forge apresenta o titular', apresentado);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (falhas) {
    console.log(`\n${falhas} falha(s)`);
    process.exit(1);
  }
  console.log('\nCertificado A1 (PFX legado e moderno) ok');
}

main().catch((e) => {
  console.error(textoSeguro(e));
  process.exit(1);
});
