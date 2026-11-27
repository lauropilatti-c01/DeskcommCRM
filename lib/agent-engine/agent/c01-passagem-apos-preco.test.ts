import { describe, expect, it } from 'vitest';
import { lerPassagemAposPreco, precoComLinkSaiu } from './c01-passagem-apos-preco';

const OFERTA = { kind: 'oferta' as const, leadId: '00000000-0000-4000-8000-000000000001', productKey: 'produto-ficticio' };
const SAIU = { kind: 'sent' as const, idempotencyKey: 'k', messageId: 'm' };

describe('(C01, -c01.39) marca do preço com link', () => {
  it('liga com o link da consulta aceito pelo canal (enviado ou segurado)', () => {
    expect(precoComLinkSaiu(OFERTA, SAIU, false)).toBe(true);
    expect(precoComLinkSaiu(OFERTA, { kind: 'queued', idempotencyKey: 'k', messageId: null }, false)).toBe(true);
  });
  it('não liga sem o link da consulta, nem com outra origem', () => {
    expect(precoComLinkSaiu(undefined, SAIU, false)).toBe(false);
    expect(precoComLinkSaiu({ ...OFERTA, kind: 'video_curso' }, SAIU, false)).toBe(false);
  });
  it('não liga na prévia (Testar)', () => {
    expect(precoComLinkSaiu(OFERTA, SAIU, true)).toBe(false);
  });
  it('não liga em already_sent, unavailable, failed nem blocked', () => {
    expect(precoComLinkSaiu(OFERTA, { kind: 'already_sent', idempotencyKey: 'k', messageId: 'm' }, false)).toBe(false);
    expect(precoComLinkSaiu(OFERTA, { kind: 'unavailable', reason: 'x' }, false)).toBe(false);
    expect(precoComLinkSaiu(OFERTA, { kind: 'failed', idempotencyKey: 'k', messageId: null }, false)).toBe(false);
    expect(precoComLinkSaiu(OFERTA, { kind: 'blocked', idempotencyKey: 'k' }, false)).toBe(false);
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
