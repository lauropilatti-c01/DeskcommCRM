-- manifest: C01 (CRM-velocidade-crm) — RLS de conversas e mensagens calcula a visibilidade do usuário uma vez por consulta (fn_conversation_visibility_sets), sem mudar quem vê o quê
--
-- Número 90001 (cinco dígitos) de propósito: é mudança do fork da C01, e a numeração de quatro
-- dígitos do autor não colide com ela. Sai daqui quando o autor incorporar a mesma correção.
--
-- Por quê: conversations_select chamava fn_can_view_conversation POR LINHA, e cada chamada faz
-- fn_is_platform_admin + 2× fn_user_role_in_org (cada uma com fn_support_context) + leitura de
-- organizations. Na produção da C01 isso custou ~11 ms por linha: a contagem de 30 dias levava
-- segundos. Aqui os fatos do usuário saem UMA vez por consulta, dentro de (select ...), que o
-- Postgres executa como initPlan. Medido numa cópia (11 identidades, duas rodadas): conjuntos de
-- conversas e mensagens idênticos antes e depois; contagem de 30 dias de ~3 s para ~5 ms.
--
-- Equivalência com fn_can_view_conversation, ramo a ramo (role vem de fn_user_role_in_org):
--   platform admin                           → fn_is_platform_admin() na policy
--   role null                                → org fora dos três conjuntos
--   role in (viewer, manager, admin)         → all_orgs
--   suporte ativo na org (vira admin/viewer) → all_orgs, e substitui o papel de user_organizations
--   outro papel (agent): assigned = uid      → own_orgs
--   outro papel, modo 'all'                  → all_orgs
--   outro papel, modo own_and_unassigned (ou ausente) e assigned is null → unassigned_orgs
--   outro papel, qualquer outro modo         → só own_orgs
-- user_organizations tem unique (user_id, organization_id): no máximo um papel por org, como o
-- `limit 1` de fn_user_role_in_org.
--
-- fn_can_view_conversation não muda: as outras policies e rotas continuam usando a função.
--
-- SECURITY DEFINER pelo mesmo motivo de fn_can_view_conversation (lê user_organizations e
-- organizations sem depender da RLS delas). É STABLE, não recebe organização por argumento e só
-- responde sobre auth.uid(): anon sem EXECUTE; authenticated precisa dele, porque a policy roda
-- como quem consulta. A varredura de anon (migration 0116) também passa por ela.
-- Idempotente: create or replace, e drop + create das duas policies (o baseline as recria).

create or replace function public.fn_conversation_visibility_sets(
  out all_orgs uuid[], out own_orgs uuid[], out unassigned_orgs uuid[])
language sql stable security definer set search_path = public as $$
  with sup as (
    select (s->>'organization_id')::uuid as org
    from (select public.fn_support_context() s) c
    where s->>'status' = 'active'
  ),
  papeis as (
    select org, 'admin'::text as role from sup  -- 'admin' ou 'viewer' na função original: os dois veem tudo
    union all
    select uo.organization_id, uo.role
    from public.user_organizations uo
    where uo.user_id = auth.uid() and uo.revoked_at is null
      and not exists (select 1 from sup where sup.org = uo.organization_id)
  ),
  fatos as (
    -- ('viewer','manager','admin') é a lista de fn_can_view_conversation: mudou lá, muda aqui.
    select p.org, p.role in ('viewer','manager','admin') as ve_tudo,
           coalesce(o.settings->>'visibility_mode', 'own_and_unassigned') as modo
    from papeis p left join public.organizations o on o.id = p.org
    where p.role is not null
  )
  select coalesce(array_agg(org) filter (where ve_tudo or modo = 'all'), '{}'),
         coalesce(array_agg(org) filter (where not ve_tudo), '{}'),
         coalesce(array_agg(org) filter (where not ve_tudo and modo = 'own_and_unassigned'), '{}')
  from fatos;
$$;

revoke all on function public.fn_conversation_visibility_sets() from public, anon;
grant execute on function public.fn_conversation_visibility_sets() to authenticated, service_role;

drop policy if exists "conversations_select" on public.conversations;
create policy "conversations_select" on public.conversations
  for select using (
    (select public.fn_is_platform_admin())
    or organization_id = any ((select v.all_orgs from public.fn_conversation_visibility_sets() v)::uuid[])
    or (assigned_to_user_id = (select auth.uid())
        and organization_id = any ((select v.own_orgs from public.fn_conversation_visibility_sets() v)::uuid[]))
    or (assigned_to_user_id is null
        and organization_id = any ((select v.unassigned_orgs from public.fn_conversation_visibility_sets() v)::uuid[]))
  );

-- A regra de mensagens continua dependendo da RLS de conversas (o exists herda a policy acima);
-- só o teste de admin passa a rodar uma vez por consulta.
drop policy if exists "messages_select" on public.messages;
create policy "messages_select" on public.messages
  for select using (
    (select public.fn_is_platform_admin())
    or exists (
      select 1 from public.conversations c
      where c.id = messages.conversation_id
    )
  );
