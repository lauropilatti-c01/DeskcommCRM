# Teste de ordenação por locale sem timeout agregado

Em 04/11/2026, duas suítes da c01.17 reprovaram por tempo no teste
`atualizacao-confere-regras-de-isolamento.test.ts`. Um caso sondava até 285
locales dentro do limite de 15 segundos. No Mac da investigação nenhum deles
reproduzia o defeito; a busca inteira era repetida em outro caso, cujo retorno
silencioso aparecia como aprovado. O arquivo não havia mudado da c01.16 para a
c01.17. Carga concorrente agravava o custo, mas não era preciso atribuí-lo só à
memória para corrigir a estrutura.

Cada locale agora tem dois casos independentes: banco íntegro com o pin e
sabotagem sem o pin. A enumeração, o baseline real, o superconjunto de políticas
e a linha de comparação extraída do `update.sh` foram preservados. O timeout
continua em 15 segundos por caso. A ausência de reprodução fica explicitamente
marcada como não medida; os casos positivos continuam executados. O descritor
de stderr é fechado ao terminar cada comparação.

A coleta respeita a ausência de awk. Com awk presente, falha ao listar locales
não é escondida como aprovação. Não houve mudança no programa, banco, prompt,
configuração da produção nem nos limites dos testes.

## Prova focal

O verificador independente executou o arquivo duas vezes: 307 casos aprovados,
285 sabotagens não reproduzidas neste Mac e zero falhas; maior caso de 140 ms.
Também retirou o pin numa cópia isolada: as duas guardas reprovaram. Uma execução
com PATH sem awk confirmou que a coleta não tenta chamar esse comando.

```sh
pnpm exec vitest run tests/unit/atualizacao-confere-regras-de-isolamento.test.ts
```

Isso é prova focal, não aprovação de uma versão. A suíte completa e a ficha da
árvore final são responsabilidade do roteiro `lab/producao/testes_versao.sh`
do projeto CRM. A comparação funcional hostil requer Linux com um locale que
reproduza a diferença entre sort e comm; uma execução sem reprodução não deve
ser apresentada como prova dessa sabotagem.
