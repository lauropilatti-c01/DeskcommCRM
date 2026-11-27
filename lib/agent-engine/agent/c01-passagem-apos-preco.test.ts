import { describe, expect, it } from 'vitest';
import { lerPassagemAposPreco, marcasDoPrecoComLink } from './c01-passagem-apos-preco';

const OFERTA = { kind: 'oferta' as const, leadId: '00000000-0000-4000-8000-000000000001', productKey: 'produto-ficticio' };
const SAIU = { kind: 'sent' as const, idempotencyKey: 'k', messageId: 'm' };
const LINK = 'https://pagina.exemplo.com.br/oferta-ficticia';
const CONSULTA = new Set([10000, 1200]); // R$ 100 e o número 12 que a consulta devolveu
const marcas = (body: string, origem: typeof OFERTA | undefined, resultado: Parameters<typeof marcasDoPrecoComLink>[2] = SAIU, preview = false) =>
  marcasDoPrecoComLink(body, origem, resultado, preview, CONSULTA);

describe('(C01, -c01.39) marcas do preço e do link', () => {
  it('preço e link da consulta na mesma bolha aceita: as duas marcas', () => {
    expect(marcas(`Sai por R$ 100 por mês: ${LINK}`, OFERTA)).toEqual({ link: true, preco: true });
  });
  it('link da consulta sem preço: só o link (achado da revisão)', () => {
    expect(marcas(`Pode garantir por aqui: ${LINK}`, OFERTA)).toEqual({ link: true, preco: false });
  });
  it('preço sem link: só o preço (a outra bolha do turno traz o link)', () => {
    expect(marcas('Sai por R$ 100 por mês.', undefined)).toEqual({ link: false, preco: true });
    expect(marcas('Sai por 100 reais por mês.', undefined)).toEqual({ link: false, preco: true });
  });
  it('número que não é dinheiro, valor fora da consulta ou outra origem: nada', () => {
    expect(marcas('São 12x sem juros, 12 meses de acesso.', undefined)).toEqual({ link: false, preco: false });
    expect(marcas(`Sai por R$ 250: ${LINK}`, OFERTA)).toEqual({ link: true, preco: false });
    expect(marcas(`Sai por R$ 100: ${LINK}`, { ...OFERTA, kind: 'video_curso' } as never)).toEqual({ link: false, preco: true });
  });
  it('queued não é aceite do provedor: nada', () => {
    expect(marcas(`Sai por R$ 100: ${LINK}`, OFERTA, { kind: 'queued', idempotencyKey: 'k', messageId: null })).toEqual({ link: false, preco: false });
  });
  it('prévia (Testar), already_sent, unavailable, failed e blocked: nada', () => {
    const corpo = `Sai por R$ 100: ${LINK}`;
    const nada = { link: false, preco: false };
    expect(marcas(corpo, OFERTA, SAIU, true)).toEqual(nada);
    expect(marcas(corpo, OFERTA, { kind: 'already_sent', idempotencyKey: 'k', messageId: 'm' })).toEqual(nada);
    expect(marcas(corpo, OFERTA, { kind: 'unavailable', reason: 'x' })).toEqual(nada);
    expect(marcas(corpo, OFERTA, { kind: 'failed', idempotencyKey: 'k', messageId: null })).toEqual(nada);
    expect(marcas(corpo, OFERTA, { kind: 'blocked', idempotencyKey: 'k' })).toEqual(nada);
  });
});

describe('(C01, -c01.39) chave c01_passagem_apos_preco', () => {
  const db = (policy: unknown) => ({ query: async () => ({ rows: [{ policy }] }) }) as never;
  it('só passa com {enabled: true}', async () => {
    expect(await lerPassagemAposPreco(db({ enabled: true }), 'org')).toBe(true);
  });
  it.each([
    ['ausente', null],
    ['desligada', { enabled: false }],
    ['inválida', { enabled: 'sim' }],
    ['com campo a mais', { enabled: true, outro: 1 }],
  ])('%s: não passa', async (_n, policy) => {
    expect(await lerPassagemAposPreco(db(policy), 'org')).toBe(false);
  });
  it('leitura que falha: não passa', async () => {
    const falha = { query: async () => { throw new Error('fora do ar'); } } as never;
    expect(await lerPassagemAposPreco(falha, 'org')).toBe(false);
  });
});
